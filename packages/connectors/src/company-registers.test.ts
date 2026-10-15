import test from "node:test";
import assert from "node:assert/strict";
import { companyAdapters, egovLegalAdapter, enforcementAdapter, gov4cLegalAdapter, kgdDebtAdapter, procurementRnuAdapter, rspAdapter } from "./adapters/companies.js";
import { courtRegisterAdapter } from "./adapters/court-register.js";
import type { FetchedDocument, HttpClient, HttpRequestOptions, HttpResult, SourceTarget } from "./types.js";

const BIN = "220740026935";
const OTHER_BIN = "190740008285";
const TARGET: SourceTarget = { projectId: "park-line", bins: [BIN, OTHER_BIN], companies: [
  { id: "mercury-internal", names: ["Mercury Construction"], bins: [BIN] },
  { id: "elit-internal", names: ["Elit Stroy group"], bins: [OTHER_BIN] },
] };
const NOW = "2026-10-15T09:30:00Z";
function response(url: string, body: string | unknown, contentType = "text/html"): HttpResult {
  const document: FetchedDocument = { url, requestedUrl: url, body: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)), contentType,
    status: 200, fetchedAt: NOW, headers: { "set-cookie": "private-session=not-public", "content-type": contentType } };
  return { access: { status: "available", message: "OK", checkedAt: NOW, httpStatus: 200 }, document };
}
function rspPage(bin = BIN, extra = "") {
  return `<style>.noise123 { display: none; }</style><form action="/ru/rsp/search"><input name="q" value="${BIN}"></form><table><thead><tr><th>БИН/ИИН</th><th>Название организации</th><th>Категория</th></tr></thead><tbody><tr><td>1634208</td><td><div>${bin.slice(0, 5)}<span class="noise123">345</span>${bin.slice(5)}</div></td><td>Товарищество с ограниченной ответственностью &quot;Mercury Construction&quot;</td><td>41201</td><td>0</td><td>Микро предпринимательство</td></tr></tbody></table><div>Всего: 1</div>${extra}<div hidden><input type="password"></div>`;
}
function application(status = "Включен в РНУ", bin = BIN, personal = "000101300001") {
  const values: [string, string][] = [
    ["БИН/ИИН поставщика", bin], ["Наименование поставщика на русском языке", 'Товарищество с ограниченной ответственностью "Mercury Construction"'],
    ["БИН заказчика", "230340000166"], ["Наименование заказчика", 'Коммунальное государственное учреждение "Заказчик"'],
    ["Основание признания (потенциального) поставщика недобросовестным участником государственных закупок", "Не исполнены обязательства по договору"],
    ["Номер решения суда/уполномоченного органа", "289157-10-26"], ["Дата решения суда/уполномоченного органа", "2026-10-15 12:21:29"],
    ["Дата вступления в законную силу решения суда/уполномоченного органа", "2026-10-15 12:21:29"], ["Планируемая дата исключения из реестра", "2028-10-15 12:21:29"],
    ["ФИО руководителя", "Физическое лицо"], ["ИИН руководителя", personal], ["Телефон заказчика", "+7 777 111 22 33"],
  ];
  return `<h2>Просмотр заявки на включение в реестр недобросовестных</h2><h3 class="application-number">Заявка №289157</h3><h3 class="application-number">Статус ${status}</h3><div class="panel-body">${values.map(([label, value]) => `<div class="row"><div class="col-sm-4">${label}</div><div class="col-sm-8">${value}</div></div>`).join("")}</div>`;
}
const applicationRecord = { externalId: "1-289157", url: "https://procurement.gov.kz/ru/registry/show_application/1/289157", kind: "official_notice" as const, data: { bin: BIN, target: TARGET } };

test("RSP extracts only source-visible BIN digits, zero employee count and corporate category", async () => {
  const http: HttpClient = { async request(url) { assert.equal(new URL(url).searchParams.get("q"), BIN); return response(url, rspPage()); } };
  const discovery = await rspAdapter.discover({ target: TARGET, externalIds: { bin: BIN }, limit: 1 }, { http });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 1);
  const fetched = await rspAdapter.fetch(discovery.records[0]!, { http });
  const normalized = await rspAdapter.normalize(fetched);
  assert.equal(normalized.participants[0]!.bin, BIN);
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury-internal" });
  assert.match(normalized.text, /Сотрудники: 0/);
  assert.match(normalized.text, /Категория: Микро предпринимательство/);
  assert.equal(normalized.dates.length, 0, "fetch time must not become a source date");
  assert.equal(fetched.document!.headers["set-cookie"], undefined);
});

test("same-name RSP and RNU records with a different BIN never match", async () => {
  const http: HttpClient = { async request(url) { return response(url, url.includes("show_application") ? application("Включен в РНУ", OTHER_BIN) : rspPage(OTHER_BIN)); } };
  const discovery = await rspAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http });
  assert.equal(discovery.records.length, 0);
  assert.equal(discovery.access.status, "error");
  const fetched = await procurementRnuAdapter.fetch(applicationRecord, { http });
  assert.equal(fetched.access.status, "error");
  assert.match(fetched.access.message, /БИН/);
});

test("RNU preserves actual active and revoked statuses, decision dates and legal participant roles", async () => {
  for (const [status, category] of [["Включен в РНУ", "active"], ["Исключен из РНУ", "revoked"]]) {
    const http: HttpClient = { async request(url) { return response(url, application(status)); } };
    const fetched = await procurementRnuAdapter.fetch(applicationRecord, { http });
    const normalized = await procurementRnuAdapter.normalize(fetched);
    assert.equal(normalized.metadata.status, status);
    assert.equal(normalized.metadata.statusCategory, category);
    assert.equal(normalized.dates.find((date) => date.kind === "decision_at")?.value, "2026-10-15");
    assert.equal(normalized.dates.find((date) => date.kind === "planned_exclusion_at")?.value, "2028-10-15");
    assert.equal(normalized.participants[0]!.role, "supplier");
    assert.equal(normalized.participants[1]!.role, "customer");
    assert.equal(normalized.metadata.publicFactsPermitted, true);
    assert.doesNotMatch(JSON.stringify(normalized), /000101300001|777 111|Физическое лицо|ИИН руководителя/);
  }
});

test("private RNU manager fields cannot alter published factual hashes", async () => {
  const normalized = [];
  for (const personal of ["000101300001", "000101300002"]) {
    const http: HttpClient = { async request(url) { return response(url, application("Включен в РНУ", BIN, personal)); } };
    normalized.push(await procurementRnuAdapter.normalize(await procurementRnuAdapter.fetch(applicationRecord, { http })));
  }
  assert.notEqual(normalized[0]!.rawHash, normalized[1]!.rawHash);
  assert.equal(normalized[0]!.significantHash, normalized[1]!.significantHash);
});

test("RNU explicit zero result differs from CAPTCHA, login and an unrecognized homepage", async () => {
  const cases: [string, string][] = [
    [`<input name="filter[biin]" value="${BIN}"><p>Показано c 1 по 0 из 0 записей</p>`, "available"],
    ['<form><div class="g-recaptcha"></div></form>', "needs_user_action"],
    ['<form><input type="password"></form>', "needs_authentication"],
    ["<h1>Портал закупок</h1>", "error"],
  ];
  for (const [html, status] of cases) {
    const http: HttpClient = { async request(url) { return response(url, html); } };
    const result = await procurementRnuAdapter.discover({ externalIds: { bin: BIN } }, { http });
    assert.equal(result.access.status, status);
    assert.equal(result.records.length, 0);
  }
});

test("enforcement uses the ordinary exact-BIN route without CAPTCHA bypass flags and verifies explicit emptiness", async () => {
  let request: HttpRequestOptions | undefined;
  const http: HttpClient = { async request(url, options) {
    request = options;
    assert.equal(new URL(url).pathname, "/rest/debtor/findErd");
    assert.equal(new URL(url).searchParams.get("size"), "2");
    assert.equal(new URL(url).searchParams.has("ignoreCaptcha"), false);
    return response(url, { content: [], pagination: { totalElements: 0, totalPages: 0, empty: true } }, "application/json");
  } };
  const result = await enforcementAdapter.discover({ externalIds: { bin: BIN }, limit: 2 }, { http });
  assert.equal(result.access.status, "available");
  assert.equal(result.records.length, 0);
  assert.deepEqual(request?.json, { bin: BIN, searchType: 1, action: "findErd" });
  const captchaHttp: HttpClient = { async request() { return { access: { status: "error", message: "HTTP 405", httpStatus: 405, checkedAt: NOW } }; } };
  assert.equal((await enforcementAdapter.discover({ externalIds: { bin: BIN } }, { http: captchaHttp })).access.status, "needs_user_action");
  const brokenHttp: HttpClient = { async request(url) { return response(url, { content: [] }, "application/json"); } };
  assert.equal((await enforcementAdapter.discover({ externalIds: { bin: BIN } }, { http: brokenHttp })).access.status, "error");
});

test("enforcement rows without returned BIN remain candidates and never supply a synthetic participant BIN", async () => {
  const row = { id: 18, typeData: 1, debtorFullName: 'ТОО "Mercury Construction"', ipStartDate: "01.10.2026", disaDepartmentName: "Департамент юстиции", ilOrgan: "Суд", officerPhone: "+77771112233", officerEmail: "private@example.kz", iin: "000101300001" };
  const http: HttpClient = { async request(url) { return response(url, { content: [row], pagination: { totalElements: 1, totalPages: 1 } }, "application/json"); } };
  const discovery = await enforcementAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http });
  const normalized = await enforcementAdapter.normalize(await enforcementAdapter.fetch(discovery.records[0]!, { http }));
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.participants[0]!.bin, null);
  assert.equal(normalized.metadata.bin, null);
  assert.equal(normalized.dates[0]!.value, "2026-10-01");
  assert.doesNotMatch(JSON.stringify(normalized), /7771112233|private@example|000101300001/);
});

test("court live-form CAPTCHA and unavailable service never become successful empty court searches", async () => {
  const http: HttpClient = { async request(url) { assert.equal(url, "https://office.sud.kz/courtActs/"); return response(url, '<form action="/courtActs/index.xhtml"><input name="j_idt43:iinOrBin"><div class="g-recaptcha"></div></form>'); } };
  const result = await courtRegisterAdapter.discover({ target: TARGET, externalIds: { bin: BIN } }, { http });
  assert.equal(result.access.status, "needs_user_action");
  assert.equal(result.records.length, 0);
  assert.match(result.access.action!, /courtActs\/index.xhtml/);
  const unavailable: HttpClient = { async request() { return { access: { status: "unavailable", message: "HTTP 503", checkedAt: NOW, httpStatus: 503 } }; } };
  assert.equal((await courtRegisterAdapter.discover({ target: TARGET }, { http: unavailable })).access.status, "unavailable");
  const homepage = await courtRegisterAdapter.discover({ url: "https://office.sud.kz/" }, { http });
  assert.equal(homepage.access.status, "needs_configuration");
  assert.equal(homepage.records.length, 0);
});

test("eGov uses the documented key query but never retains it in records, provenance or diagnostics", async () => {
  const key = "fixture-private-api-key";
  const http: HttpClient = { async request(url) {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, "/api/v4/gbd_ul/v1");
    assert.equal(parsed.searchParams.get("apiKey"), key);
    assert.deepEqual(JSON.parse(parsed.searchParams.get("source")!), { query: { match: { bin: BIN } }, size: 5 });
    return response(url, [{ id: 91, bin: BIN, nameru: 'ТОО "Mercury Construction"', namekz: '"Mercury Construction" ЖШС', datereg: "06.07.2022", statusru: "Действующий", director: "Частное физическое лицо", addressru: "г. Усть-Каменогорск", okedru: "Строительство жилых зданий" }], "application/json");
  } };
  const discovery = await egovLegalAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http, credentials: { apiKey: key } });
  assert.equal(discovery.records.length, 1);
  assert.doesNotMatch(JSON.stringify(discovery), /fixture-private-api-key|private-session/);
  const normalized = await egovLegalAdapter.normalize(await egovLegalAdapter.fetch(discovery.records[0]!, { http }));
  assert.equal(normalized.dates.find((date) => date.kind === "registered_at")?.value, "2022-07-06");
  assert.equal(normalized.metadata.statusCategory, "active");
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury-internal" });
  assert.doesNotMatch(JSON.stringify(normalized), /fixture-private-api-key|Частное физическое лицо|director/);
  const invalidKey: HttpClient = { async request() { return { access: { status: "forbidden", message: `Bad URL ?apiKey=${key}`, checkedAt: NOW, httpStatus: 403 } }; } };
  const invalid = await egovLegalAdapter.discover({ externalIds: { bin: BIN } }, { http: invalidKey, credentials: { apiKey: key } });
  assert.equal(invalid.access.status, "needs_authentication");
  assert.doesNotMatch(JSON.stringify(invalid), /fixture-private-api-key/);
});

test("eGov missing credentials, explicit no records and same-name different BIN remain distinct", async () => {
  let calls = 0;
  const noRequest: HttpClient = { async request() { calls += 1; throw new Error("Unexpected request"); } };
  const missing = await egovLegalAdapter.discover({ externalIds: { bin: BIN } }, { http: noRequest });
  assert.equal(missing.access.status, "needs_authentication");
  assert.equal(calls, 0);
  assert.match(missing.access.action!, /profile\/apikeylist/);
  const empty: HttpClient = { async request(url) { return response(url, [], "application/json"); } };
  const absent = await egovLegalAdapter.discover({ externalIds: { bin: BIN } }, { http: empty, credentials: { apiKey: "fixture-key" } });
  assert.equal(absent.access.status, "available");
  assert.equal(absent.records.length, 0);
  const other: HttpClient = { async request(url) { return response(url, [{ id: 91, bin: OTHER_BIN, nameru: 'ТОО "Mercury Construction"' }], "application/json"); } };
  const mismatch = await egovLegalAdapter.discover({ externalIds: { bin: BIN }, target: TARGET }, { http: other, credentials: { apiKey: "fixture-key" } });
  assert.equal(mismatch.access.status, "error");
  assert.equal(mismatch.records.length, 0);
});

test("eGov liquidation-in-progress is not silently promoted to a revoked legal entity", async () => {
  for (const [status, expected] of [["Ликвидирован", "revoked"], ["В процессе ликвидации", "unknown"]]) {
    const http: HttpClient = { async request(url) { return response(url, [{ id: 91, bin: BIN, nameru: 'ТОО "Mercury Construction"', statusru: status }], "application/json"); } };
    const discovery = await egovLegalAdapter.discover({ externalIds: { bin: BIN }, target: TARGET }, { http, credentials: { apiKey: "fixture-key" } });
    const normalized = await egovLegalAdapter.normalize(await egovLegalAdapter.fetch(discovery.records[0]!, { http }));
    assert.equal(normalized.metadata.status, status);
    assert.equal(normalized.metadata.statusCategory, expected);
  }
});

test("KGD parses documented debt amounts and source calculation dates with both credentials kept private", async () => {
  const credentials = { apiKey: "fixture-portal-token", bearerToken: "fixture-account-token" };
  const http: HttpClient = { async request(url, options) {
    const query = new URL(url);
    assert.equal(query.pathname, "/services/isnaportalsync/public/tax-debt-info");
    assert.equal(query.searchParams.get("taxpayerCode"), BIN);
    assert.equal(query.searchParams.get("personalAccountToken"), credentials.bearerToken);
    assert.deepEqual(options?.authentication, { origin: "https://portal.kgd.gov.kz", headers: { "x-portal-token": credentials.apiKey } });
    return response(url, { iinBin: BIN, totalArrear: "-100.25", totalTaxArrear: "-90.25", pensionContributionArrear: "10.00", socialContributionArrear: 0, socialHealthInsuranceArrear: 0,
      taxOrgInfos: [{ charCode: "631001", nameRu: "Управление государственных доходов", reportAcrualDate: "2026-10-14", totalArrear: "-100.25", taxpayerInfo: {
        iinBin: BIN, nameRu: 'ТОО "Mercury Construction"', taxArrear: "-90.25", poenaArrear: "-10.00", totalArrear: "-100.25", privatePhone: "+77771112233",
        bccArrearsInfos: [{ bcc: "101110", bccNameRu: "Корпоративный подоходный налог", taxArrear: "-90.25", poenaArrear: "-10.00", totalArrear: "-100.25" }],
      } }],
    }, "application/json");
  } };
  const discovery = await kgdDebtAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http, credentials });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 1);
  assert.doesNotMatch(JSON.stringify(discovery), /fixture-portal-token|fixture-account-token|private-session/);
  const normalized = await kgdDebtAdapter.normalize(await kgdDebtAdapter.fetch(discovery.records[0]!, { http }));
  assert.equal(normalized.dates.find((date) => date.kind === "debt_as_of")?.value, "2026-10-14");
  assert.equal(normalized.participants[0]!.role, "taxpayer");
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury-internal" });
  assert.doesNotMatch(JSON.stringify(normalized), /fixture-portal-token|fixture-account-token|7771112233/);
});

test("KGD reported zero debt is a fact, while denied access, wrong BIN and taxpayer registration are not", async () => {
  const credentials = { apiKey: "fixture-portal-token", bearerToken: "fixture-account-token" };
  const zero: HttpClient = { async request(url) { return response(url, { iinBin: BIN, totalArrear: 0, totalTaxArrear: 0, taxOrgInfos: [] }, "application/json"); } };
  const discovery = await kgdDebtAdapter.discover({ externalIds: { bin: BIN }, target: TARGET }, { http: zero, credentials });
  const normalized = await kgdDebtAdapter.normalize(await kgdDebtAdapter.fetch(discovery.records[0]!, { http: zero }));
  assert.equal(normalized.participants[0]!.name, null);
  assert.equal(normalized.dates.length, 0);
  const wrong: HttpClient = { async request(url) { return response(url, { iinBin: OTHER_BIN, totalArrear: 0, taxOrgInfos: [] }, "application/json"); } };
  assert.equal((await kgdDebtAdapter.discover({ externalIds: { bin: BIN } }, { http: wrong, credentials })).access.status, "error");
  const registration: HttpClient = { async request(url) { return response(url, { taxpayerPortalSearchResponses: [{ code: BIN, taxpayerType: "UL", name: 'ТОО "Mercury Construction"', beginDate: "2022-07-06" }] }, "application/json"); } };
  assert.equal((await kgdDebtAdapter.discover({ externalIds: { bin: BIN } }, { http: registration, credentials })).access.status, "error");
  const denied: HttpClient = { async request() { return { access: { status: "not_found", message: "HTTP 404", checkedAt: NOW, httpStatus: 404 } }; } };
  assert.equal((await kgdDebtAdapter.discover({ externalIds: { bin: BIN } }, { http: denied, credentials })).access.status, "forbidden");
  const missing = await kgdDebtAdapter.discover({ externalIds: { bin: BIN } }, { http: zero, credentials: { apiKey: "fixture-portal-token" } });
  assert.equal(missing.access.status, "needs_authentication");
  assert.match(missing.access.message, /personalAccountToken/);
  assert.equal(missing.records.length, 0);
});

test("corporate collectors reject personal IIN instead of projecting personal taxpayer records", async () => {
  let calls = 0;
  const http: HttpClient = { async request() { calls += 1; throw new Error("Personal taxpayer request must not be sent"); } };
  for (const adapter of companyAdapters) {
    const result = await adapter.discover({ externalIds: { bin: "000101300001" } }, { http });
    assert.equal(result.access.status, "needs_configuration");
    assert.equal(result.records.length, 0);
  }
  assert.equal(calls, 0);
});

test("RNU follows canonical procurement search, corporate decision list and exact application links", async () => {
  const requested: string[] = [];
  const http: HttpClient = { async request(url) {
    const parsed = new URL(url);
    requested.push(parsed.pathname);
    assert.equal(parsed.origin, "https://procurement.gov.kz");
    if (parsed.pathname === "/ru/registry/rnu") {
      assert.equal(parsed.searchParams.get("filter[biin]"), BIN);
      return response(url, `<input name="filter[biin]" value="${BIN}"><a href="https://procurement.gov.kz/ru/registry/rnu/1/${BIN}">ТОО Mercury Construction</a>`);
    }
    if (parsed.pathname === `/ru/registry/rnu/1/${BIN}`) {
      return response(url, `<table><tbody><tr><td>1-289157</td><td>Заказчик</td><td>230340000166</td><td><a href="/ru/registry/show_application/1/289157">ТОО Mercury Construction</a></td><td>${BIN}</td></tr></tbody></table>`);
    }
    assert.equal(parsed.pathname, "/ru/registry/show_application/1/289157");
    return response(url, application());
  } };
  const discovery = await procurementRnuAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 1);
  assert.equal(discovery.records[0]!.url, applicationRecord.url);
  const normalized = await procurementRnuAdapter.normalize(await procurementRnuAdapter.fetch(discovery.records[0]!, { http }));
  assert.equal(normalized.metadata.status, "Включен в РНУ");
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury-internal" });
  assert.match(String(normalized.metadata.publicFactsBasis), /^https:\/\/procurement\.gov\.kz\//);
  assert.deepEqual(requested, ["/ru/registry/rnu", `/ru/registry/rnu/1/${BIN}`, "/ru/registry/show_application/1/289157"]);
});

test("Gov4C binds a successful exact BIN lookup to its request evidence without inventing eGov fields", async () => {
  const http: HttpClient = { async request(url) {
    const query = new URL(url);
    assert.equal(query.origin, "https://map.gov4c.kz");
    assert.equal(query.pathname, "/egkn/rest/cabinet/checkUl");
    assert.equal(query.searchParams.get("bin"), BIN);
    return response(url, { organization: 'ТОО "Mercury Construction"', organizationKz: '"Mercury Construction" ЖШС', resultCode: "1", resultMessage: "Запрос обработан успешно", phone: "+77771112233", iin: "000101300001" }, "application/json");
  } };
  const discovery = await gov4cLegalAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 1);
  const normalized = await gov4cLegalAdapter.normalize(await gov4cLegalAdapter.fetch(discovery.records[0]!, { http }));
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury-internal" });
  assert.equal(normalized.participants[0]!.bin, BIN);
  assert.equal(normalized.metadata.identityBasis, "exact_official_bin_lookup");
  assert.equal(normalized.metadata.returnedBinPresent, false);
  assert.equal(normalized.identity?.evidence.find((item) => item.locator === "request:query:bin")?.quote, BIN);
  assert.equal(normalized.identity?.evidence.find((item) => item.locator.endsWith(":field:resultCode"))?.quote, "1");
  assert.match(normalized.text, /БИН запроса: 220740026935/);
  assert.equal(normalized.metadata.status, null);
  assert.equal(normalized.dates.length, 0);
  assert.doesNotMatch(JSON.stringify(normalized), /7771112233|000101300001/);
});

test("Gov4C explicit not-found differs from CAPTCHA, authentication, unknown codes and a changed BIN", async () => {
  const cases: [unknown, string, string][] = [
    [{ resultCode: "00001", resultMessage: "Не найдено ни одного юридического лица" }, "application/json", "available"],
    [{ organization: 'ТОО "Mercury Construction"', resultCode: "99999", resultMessage: "Неизвестный результат" }, "application/json", "error"],
    ['<form><div class="g-recaptcha"></div></form>', "text/html", "needs_user_action"],
    ['<form><input type="password"></form>', "text/html", "needs_authentication"],
  ];
  for (const [body, contentType, status] of cases) {
    const http: HttpClient = { async request(url) { return response(url, body, contentType); } };
    const result = await gov4cLegalAdapter.discover({ externalIds: { bin: BIN }, target: TARGET }, { http });
    assert.equal(result.access.status, status);
    assert.equal(result.records.length, 0);
  }
  const wrongBin: HttpClient = { async request(url) { return response(url.replace(BIN, OTHER_BIN), { organization: 'ТОО "Mercury Construction"', resultCode: "1" }, "application/json"); } };
  const mismatch = await gov4cLegalAdapter.discover({ externalIds: { bin: BIN }, target: TARGET }, { http: wrongBin });
  assert.equal(mismatch.access.status, "error");
  assert.equal(mismatch.records.length, 0);
});
