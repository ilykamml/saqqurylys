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
function rnuListing(bin: string, ids: number[]): string {
  return `<table><tbody>${ids.map(id => `<tr><td>1-${id}</td><td></td><td></td><td><a href="/ru/registry/show_application/1/${id}">Synthetic supplier decision</a></td><td>${bin}</td></tr>`).join("")}</tbody></table>`;
}

const ENFORCEMENT_BIN = "150240031016";
const ENFORCEMENT_TARGET: SourceTarget = { companyId: "alpha-bet-internal", bins: [ENFORCEMENT_BIN], companies: [
  { id: "alpha-bet-internal", names: ["Alpha-bet"], bins: [ENFORCEMENT_BIN] },
] };
// Captured official corporate rows/detail from enforcement-public-access; private values are replaced with sentinels.
const ENFORCEMENT_ROW = {
  id: 14727551, typeData: 0, uid: "aa877b02-52b8-b44c-e053-0501a8c04f9c",
  debtorFullName: 'Товарищество с ограниченной ответственностью "Alpha-bet" (Альфа-Бэт)', debtorIinBin: ENFORCEMENT_BIN,
  ipStartDate: "16.07.2020 00:00:00", banStartDate: null, hasTravelBan: true, chsi: true,
  ilOrgan_ru: "Частные судебные исполнители г. Алматы", ilOrgan_kk: "Частные судебные исполнители г. Алматы",
  disaDepartmentName_ru: "Частные судебные исполнители г.Алматы", disaDepartmentName_kk: "Алматы қаласының жеке сот орындаушылары",
  officerFullName: "private-executor-sentinel", officerPhone: "+77771112233",
};
const ENFORCEMENT_ROWS = [
  ENFORCEMENT_ROW,
  { ...ENFORCEMENT_ROW, id: 15974472, uid: "b3bec05c-bc51-22cc-e053-05cba8c0034c", debtorFullName: 'ТОО "Alpha-bet" (Альфа-Бэт)', ipStartDate: "10.11.2020 00:00:00",
    ilOrgan_ru: "Специализированный межрайонный экономический суд города Алматы", ilOrgan_kk: "Специализированный межрайонный экономический суд города Алматы" },
  { ...ENFORCEMENT_ROW, id: 16774050, uid: "b8671ae4-42b7-4e9e-e053-05cba8c09cb0", debtorFullName: 'ТОВАРИЩЕСТВО С ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ "ALPHA-BET" (АЛЬФА-БЭТ)', ipStartDate: "08.01.2021 00:00:00", banStartDate: "06.10.2025",
    ilOrgan_ru: "Специализированный межрайонный экономический суд г.Астаны", ilOrgan_kk: "Специализированный межрайонный экономический суд г.Астаны",
    disaDepartmentName_ru: "Частные судебные исполнители г.Астана", disaDepartmentName_kk: "Астана қаласының жеке сот орындаушылары" },
  { ...ENFORCEMENT_ROW, id: 17093857, uid: "b9d05461-f78c-7289-e053-05cba8c012a7", debtorFullName: 'ТОВАРИЩЕСТВО С ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ "ALPHA-BET" (АЛЬФА-БЭТ)', ipStartDate: "26.01.2021 00:00:00", banStartDate: "06.10.2025",
    ilOrgan_ru: "Специализированный межрайонный экономический суд г.Астаны", ilOrgan_kk: "Специализированный межрайонный экономический суд г.Астаны",
    disaDepartmentName_ru: "Частные судебные исполнители г.Астана", disaDepartmentName_kk: "Астана қаласының жеке сот орындаушылары" },
  { ...ENFORCEMENT_ROW, id: 18090188, uid: "c04dc668-fbb1-ad4f-e053-05cba8c0d34d", ipStartDate: "19.04.2021 00:00:00", banStartDate: "18.08.2022",
    ilOrgan_ru: "Нотариальная палата по г.Алматы", ilOrgan_kk: "Нотариальная палата по г.Алматы" },
];
const ENFORCEMENT_DETAIL = {
  primaryAccount: { iik: "private-account-sentinel", bik: "private-bank-sentinel" },
  secondaryAccount: { iik: "private-secondary-account-sentinel" },
  detailInfo: {
    execProcNum: "1528/20-75-4724", ipStartDate: "16.07.2020", debtorFullName: ENFORCEMENT_ROW.debtorFullName, recoveryAmount: 379055.0, docDebtAmount: 379055.0,
    status_ru: "На исполнении, 16.07.2020", status_kk: "Орындау үстінде, 16.07.2020", execDocNum: "б/н",
    ilOrgan_ru: ENFORCEMENT_ROW.ilOrgan_ru, ilOrgan_kk: ENFORCEMENT_ROW.ilOrgan_kk,
    disaDepartmentName_ru: ENFORCEMENT_ROW.disaDepartmentName_ru, disaDepartmentName_kk: ENFORCEMENT_ROW.disaDepartmentName_kk,
    officerFullName: "private-executor-sentinel", officerPhone: "+77771112233", officerEmail: "private@example.kz",
    officerAddress: "private-address-sentinel", recovererFullName: "private-claimant-sentinel", debtorIin: "000101300001",
  },
};
function enforcementSummary(content: Record<string, unknown>[] = ENFORCEMENT_ROWS, total = 6, page = 0, searchId = "f2904f61-0b90-423e-9676-b9d44b98cdab") {
  const totalPages = Math.ceil(total / 5);
  return { content, pagination: { totalPages, totalElements: total, pageNumber: page, pageSize: 5, last: totalPages === 0 || page === totalPages - 1,
    first: page === 0, empty: content.length === 0, searchId } };
}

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

test("RNU pagination resumes every decision and every proven BIN beyond the five-item limit", async () => {
  const bins = [BIN, OTHER_BIN, ENFORCEMENT_BIN, "240540037530", "050540001004", "240640025697"];
  const rows = new Map(bins.map((bin, index) => [bin, index === 0 ? Array.from({ length: 7 }, (_, row) => 700000 + row) : index === 5 ? [800000, 800001] : []]));
  const queried: string[] = [];
  let requests = 0;
  const http: HttpClient = { async request(raw) {
    requests++;
    const url = new URL(raw);
    if (url.pathname === "/ru/registry/rnu") {
      const bin = url.searchParams.get("filter[biin]") ?? "";
      const ids = rows.get(bin);assert.ok(ids);queried.push(bin);
      return response(raw, `<input name="filter[biin]" value="${bin}">${ids.length ? `<a href="/ru/registry/rnu/1/${bin}">Decisions</a>` : "<p>Показано c 1 по 0 из 0 записей</p>"}`);
    }
    const bin = url.pathname.split("/").at(-1)!;
    const ids = rows.get(bin);assert.ok(ids);
    return response(raw, rnuListing(bin, ids));
  } };
  const found: string[] = [];
  let cursor: string | undefined;
  for (let call = 0; call < 3; call++) {
    const before = requests;
    const result = await procurementRnuAdapter.discover({ target: { ...TARGET, bins }, limit: 5, cursor }, { http });
    assert.equal(result.access.status, "available");
    assert.equal(result.records.length, call === 0 ? 5 : 2);
    assert.ok(requests - before <= 10, "A continuation must retain the bounded five-BIN request batch");
    assert.equal(result.coverage.complete, false);
    found.push(...result.records.map(record => record.externalId));
    assert.deepEqual(result.records.map(record => record.data?.bin), Array(result.records.length).fill(call === 2 ? bins[5] : BIN));
    cursor = result.nextCursor;assert.equal(Boolean(cursor), call < 2);
  }
  assert.deepEqual(found, [...Array.from({ length: 7 }, (_, row) => `1-${700000 + row}`), "1-800000", "1-800001"]);
  assert.equal(new Set(found).size, 9);
  assert.deepEqual([...new Set(queried)], bins);
});

test("RNU continuation rejects another BIN scope and preserves its offset through denied access", async () => {
  let requests = 0;
  let denied = false;
  const http: HttpClient = { async request(raw) {
    requests++;
    const url = new URL(raw);
    if (url.pathname === "/ru/registry/rnu") return response(raw, `<input name="filter[biin]" value="${BIN}"><a href="/ru/registry/rnu/1/${BIN}">Decisions</a>`);
    return response(raw, denied ? '<form><div class="g-recaptcha"></div></form>' : rnuListing(BIN, [900000, 900001, 900002, 900003]));
  } };
  const first = await procurementRnuAdapter.discover({ externalIds: { bin: BIN }, limit: 2 }, { http });
  assert.deepEqual(first.records.map(record => record.externalId), ["1-900000", "1-900001"]);assert.ok(first.nextCursor);
  const before = requests;
  for (const cursor of [first.nextCursor, "malformed!"]) {
    const invalid = await procurementRnuAdapter.discover({ externalIds: { bin: OTHER_BIN }, limit: 2, cursor }, { http });
    assert.equal(invalid.access.status, "needs_configuration");assert.equal(invalid.records.length, 0);
  }
  assert.equal(requests, before, "A cursor for another BIN must not fetch or expose its records");
  denied = true;
  const blocked = await procurementRnuAdapter.discover({ externalIds: { bin: BIN }, limit: 2, cursor: first.nextCursor }, { http });
  assert.equal(blocked.access.status, "needs_user_action");assert.equal(blocked.records.length, 0);assert.equal(blocked.nextCursor, first.nextCursor);
  denied = false;
  const resumed = await procurementRnuAdapter.discover({ externalIds: { bin: BIN }, limit: 2, cursor: blocked.nextCursor }, { http });
  assert.equal(resumed.access.status, "available");assert.equal(resumed.nextCursor, undefined);
  assert.deepEqual(resumed.records.map(record => record.externalId), ["1-900002", "1-900003"]);
});

test("enforcement distinguishes Mercury's explicit scoped zero from denied access and malformed emptiness", async () => {
  let request: HttpRequestOptions | undefined;
  const http: HttpClient = { async request(url, options) {
    request = options;
    return response(url, enforcementSummary([], 0, 0, "699e5a71-6d23-4f79-93e5-b086817a36c5"), "application/json");
  } };
  const result = await enforcementAdapter.discover({ externalIds: { bin: BIN }, limit: 2 }, { http });
  assert.equal(result.access.status, "available");
  assert.equal(result.records.length, 0);
  assert.equal(result.nextCursor, undefined);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(request?.json, { bin: BIN, searchType: 1, action: "findErd" });
  const denied: HttpClient = { async request() { return { access: { status: "error", message: "HTTP 405", httpStatus: 405, checkedAt: NOW } }; } };
  assert.equal((await enforcementAdapter.discover({ externalIds: { bin: BIN } }, { http: denied })).access.status, "needs_user_action");
  for (const body of [{ content: [] }, { content: [], pagination: { totalElements: 0 } },
    { ...enforcementSummary([], 0), pagination: { ...enforcementSummary([], 0).pagination, empty: false } }]) {
    const broken: HttpClient = { async request(url) { return response(url, body, "application/json"); } };
    const invalid = await enforcementAdapter.discover({ externalIds: { bin: BIN } }, { http: broken });
    assert.equal(invalid.access.status, "error");
    assert.equal(invalid.records.length, 0);
  }
});

test("captured Alpha-bet summary and bound official detail retain company proof, dates, amount and private originals", async () => {
  const summaryBody = `${JSON.stringify(enforcementSummary(), null, 2)}\n`;
  const detailBody = `${JSON.stringify(ENFORCEMENT_DETAIL, null, 2)}\n`;
  let detailRequests = 0;
  const http: HttpClient = { async request(url) {
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://aisoip.adilet.gov.kz");
    if (parsed.pathname === "/rest/debtor/findErd") return response(url, summaryBody, "application/json");
    detailRequests += 1;
    assert.equal(parsed.pathname, "/rest/debtor/findErd/detail");
    assert.deepEqual(Object.fromEntries(parsed.searchParams), {
      id: "14727551", typedata: "0", uuid: ENFORCEMENT_ROW.uid, searchid: "f2904f61-0b90-423e-9676-b9d44b98cdab",
    });
    return response(url, detailBody, "application/json");
  } };
  const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, target: ENFORCEMENT_TARGET, limit: 1 }, { http });
  assert.equal(discovery.access.status, "available");
  assert.ok(discovery.nextCursor, "one selected record is not the whole six-record register");
  const fetched = await enforcementAdapter.fetch(discovery.records[0]!, { http });
  assert.equal(fetched.access.status, "available");
  assert.equal(detailRequests, 1);
  const normalized = await enforcementAdapter.normalize(fetched);
  const fields = Object.fromEntries((normalized.metadata.fields as { key: string; value: string }[]).map(({ key, value }) => [key, value]));
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "alpha-bet-internal" });
  assert.equal(normalized.participants[0]!.bin, ENFORCEMENT_BIN);
  assert.equal(normalized.participants[0]!.role, "debtor");
  assert.equal(normalized.identity?.evidence[0]!.locator, "enforcement:summary:json:$.content[0].debtorIinBin");
  assert.equal(normalized.dates[0]!.value, "2020-07-16");
  assert.equal(normalized.dates[0]!.precision, "day");
  assert.equal(normalized.dates[0]!.provenance.quote, "16.07.2020 00:00:00");
  assert.equal(fields.proceeding_number, "1528/20-75-4724");
  assert.equal(fields.amount, "379055");
  assert.equal(normalized.metadata.amountCurrency, "KZT");
  assert.equal(fields.authority, ENFORCEMENT_ROW.ilOrgan_ru);
  assert.equal(fields.department, ENFORCEMENT_ROW.disaDepartmentName_ru);
  assert.equal(normalized.metadata.status, "На исполнении, 16.07.2020");
  assert.equal(normalized.provenance.find((item) => item.locator.endsWith(".recoveryAmount"))?.locator, "enforcement:detail:json:$.detailInfo.recoveryAmount");
  assert.equal(normalized.url, "https://aisoip.adilet.gov.kz/debtors");
  assert.ok(normalized.provenance.every((item) => item.sourceUrl === normalized.url));
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.deepEqual(normalized.metadata.pagination, { totalElements: 6, totalPages: 2, pageNumber: 0, pageSize: 5, last: false, returnedRows: 5 });
  assert.equal(normalized.warnings.length, 0);
  assert.doesNotMatch(JSON.stringify(normalized), /private-|7771112233|000101300001|primaryAccount|officerFullName|recovererFullName|f2904f61|aa877b02|rest\/debtor/);
  const archive = JSON.parse(new TextDecoder().decode(fetched.document!.body));
  assert.equal(archive.format, "aisoip-enforcement-responses-1");
  assert.equal(Buffer.from(archive.summary.body, "base64").toString("utf8"), summaryBody);
  assert.equal(Buffer.from(archive.detail.body, "base64").toString("utf8"), detailBody);
  assert.equal(archive.summary.fetchedAt, NOW);
  assert.equal(archive.detail.fetchedAt, NOW);
  assert.equal(new URL(archive.detail.requestedUrl).searchParams.get("uuid"), ENFORCEMENT_ROW.uid);
  assert.equal(archive.summary.headers["set-cookie"], undefined);
  assert.equal(archive.detail.headers["set-cookie"], undefined);
});

test("enforcement rows without returned BIN remain candidates without synthetic BIN proof or guessed details", async () => {
  const row = { ...ENFORCEMENT_ROW, debtorIinBin: undefined, debtorFullName: 'ТОО "Mercury Construction"', ipStartDate: "01.10.2026",
    ilOrgan_ru: null, ilOrgan_kk: "Сот", disaDepartmentName_ru: null, disaDepartmentName_kk: "Әділет департаменті", debtorIin: "000101300001" };
  const http: HttpClient = { async request(url) {
    assert.equal(new URL(url).pathname, "/rest/debtor/findErd");
    return response(url, enforcementSummary([row], 1), "application/json");
  } };
  const discovery = await enforcementAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http });
  const normalized = await enforcementAdapter.normalize(await enforcementAdapter.fetch(discovery.records[0]!, { http }));
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.participants[0]!.bin, null);
  assert.equal(normalized.metadata.bin, null);
  assert.equal(normalized.dates[0]!.value, "2026-10-01");
  assert.equal(normalized.provenance.find((item) => item.locator.endsWith(".ilOrgan_kk"))?.quote, "Сот");
  assert.equal(normalized.provenance.find((item) => item.locator.endsWith(".disaDepartmentName_kk"))?.quote, "Әділет департаменті");
  assert.equal((normalized.metadata.detailAccess as HttpResult["access"]).status, "no_coverage");
  assert.doesNotMatch(JSON.stringify(normalized), /private-|7771112233|000101300001/);
});

test("enforcement rejects returned corporate BIN mismatches, personal identifiers and mismatched detail identity", async () => {
  for (const debtorIinBin of [BIN, "000101300001", "not-a-bin"]) {
    const http: HttpClient = { async request(url) { return response(url, enforcementSummary([{ ...ENFORCEMENT_ROW, debtorIinBin }], 1), "application/json"); } };
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, target: ENFORCEMENT_TARGET }, { http });
    assert.equal(discovery.access.status, "error");
    assert.equal(discovery.records.length, 0);
  }
  for (const identity of [{ debtorIinBin: BIN }, { debtorFullName: 'ТОО "Другая компания"' }]) {
    const http: HttpClient = { async request(url) {
      return response(url, new URL(url).pathname.endsWith("/detail") ? { ...ENFORCEMENT_DETAIL, detailInfo: { ...ENFORCEMENT_DETAIL.detailInfo, ...identity } } : enforcementSummary(), "application/json");
    } };
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, target: ENFORCEMENT_TARGET, limit: 1 }, { http });
    const fetched = await enforcementAdapter.fetch(discovery.records[0]!, { http });
    assert.equal(fetched.access.status, "error");
    assert.equal(fetched.document, undefined);
  }
});

test("a preserved enforcement detail cannot be rebound to another summary row or search session", async () => {
  const http: HttpClient = { async request(url) {
    return response(url, new URL(url).pathname.endsWith("/detail") ? ENFORCEMENT_DETAIL : enforcementSummary(), "application/json");
  } };
  const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, limit: 1 }, { http });
  const fetched = await enforcementAdapter.fetch(discovery.records[0]!, { http });
  for (const key of ["id", "typedata", "uuid", "searchid"]) {
    const archive = JSON.parse(new TextDecoder().decode(fetched.document!.body));
    const url = new URL(archive.detail.url);
    url.searchParams.set(key, "different-returned-identifier");
    archive.detail.url = url.toString();
    await assert.rejects(enforcementAdapter.normalize({ ...fetched, document: { ...fetched.document!, body: new TextEncoder().encode(JSON.stringify(archive)) } }));
  }
});

test("optional enforcement detail failure retains the ordinary summary original and never invents detail facts", async () => {
  for (const scenario of ["not_found", "rate_limited", "captcha", "malformed", "budget"] as const) {
    const http: HttpClient = { async request(url) {
      if (!new URL(url).pathname.endsWith("/detail")) return response(url, enforcementSummary(ENFORCEMENT_ROWS.map((row) => ({
        ...row, execProcNum: "not-a-detail-number", debtAmount: 999, status: "not-a-detail-status",
      }))), "application/json");
      if (scenario === "captcha") return response(url, '<form><div class="g-recaptcha"></div></form>');
      if (scenario === "malformed") return response(url, {}, "application/json");
      return { access: { status: scenario === "budget" ? "error" : scenario, message: scenario === "budget" ? "Source request budget exhausted" : scenario, checkedAt: NOW } };
    } };
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, target: ENFORCEMENT_TARGET, limit: 1 }, { http });
    const fetched = await enforcementAdapter.fetch(discovery.records[0]!, { http });
    assert.equal(fetched.access.status, "available", scenario);
    assert.deepEqual(fetched.document!.body, discovery.records[0]!.document!.body);
    const normalized = await enforcementAdapter.normalize(fetched);
    const fields = normalized.metadata.fields as { key: string; value: string }[];
    assert.equal(fields.some(({ key }) => ["proceeding_number", "amount", "status"].includes(key)), false, scenario);
    assert.equal(normalized.metadata.status, null);
    assert.equal(normalized.metadata.originalRepresentation, "official-summary-response");
    assert.equal(normalized.metadata.detailOriginal, null);
    assert.equal((normalized.metadata.detailAccess as HttpResult["access"]).status,
      scenario === "captcha" ? "needs_user_action" : scenario === "malformed" || scenario === "budget" ? "error" : scenario);
    assert.equal(normalized.dates[0]!.value, "2020-07-16");
    assert.equal(normalized.participants[0]!.bin, ENFORCEMENT_BIN);
    assert.ok(normalized.warnings.length);
  }
});

test("missing returned detail handles do not trigger guessed lookups or accept garbage enforcement dates", async () => {
  for (const date of ["31.02.2020 00:00:00", "16.07.2020 24:00:00", "16.07.2020 00:60:00", "16.07.2020 00:00:00 trailing"]) {
    const http: HttpClient = { async request(url) {
      assert.equal(new URL(url).pathname, "/rest/debtor/findErd");
      return response(url, enforcementSummary([{ ...ENFORCEMENT_ROW, uid: undefined, ipStartDate: date }], 1), "application/json");
    } };
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, limit: 1 }, { http });
    const normalized = await enforcementAdapter.normalize(await enforcementAdapter.fetch(discovery.records[0]!, { http }));
    assert.equal(normalized.dates.length, 0, date);
    assert.equal((normalized.metadata.fields as { key: string; value: string }[]).find(({ key }) => key === "ip_start_date")?.value, date);
    assert.equal((normalized.metadata.detailAccess as HttpResult["access"]).status, "no_coverage");
    assert.ok(normalized.warnings.length);
  }
});

test("same enforcement summary with changed useful detail creates a different factual revision", async () => {
  const normalized = [];
  for (const update of [{}, { recoveryAmount: 379056 }, { execProcNum: "1528/20-75-4725" }, { status_ru: "Окончено" }]) {
    const http: HttpClient = { async request(url) {
      return response(url, new URL(url).pathname.endsWith("/detail") ? { ...ENFORCEMENT_DETAIL, detailInfo: { ...ENFORCEMENT_DETAIL.detailInfo, ...update } } : enforcementSummary(), "application/json");
    } };
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, limit: 1 }, { http });
    normalized.push(await enforcementAdapter.normalize(await enforcementAdapter.fetch(discovery.records[0]!, { http })));
  }
  assert.equal(new Set(normalized.map(({ rawHash }) => rawHash)).size, 4);
  assert.equal(new Set(normalized.map(({ significantHash }) => significantHash)).size, 4);
});

test("enforcement private values, fetch times and transient search sessions cannot alter factual hashes", async () => {
  const normalized = [];
  for (const revision of [1, 2]) {
    const http: HttpClient = { async request(url) {
      const result = response(url, new URL(url).pathname.endsWith("/detail") ? {
        ...ENFORCEMENT_DETAIL, primaryAccount: { iik: `private-account-${revision}` },
        detailInfo: { ...ENFORCEMENT_DETAIL.detailInfo, officerFullName: `private-officer-${revision}`, officerPhone: `private-phone-${revision}`, recovererFullName: `private-person-${revision}` },
      } : enforcementSummary(ENFORCEMENT_ROWS, 6, 0, `returned-search-session-${revision}`), "application/json");
      result.document!.fetchedAt = `2026-10-15T09:30:0${revision}Z`;
      return result;
    } };
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, limit: 1 }, { http });
    normalized.push(await enforcementAdapter.normalize(await enforcementAdapter.fetch(discovery.records[0]!, { http })));
  }
  assert.notEqual(normalized[0]!.rawHash, normalized[1]!.rawHash);
  assert.equal(normalized[0]!.normalizedHash, normalized[1]!.normalizedHash);
  assert.equal(normalized[0]!.significantHash, normalized[1]!.significantHash);
});

test("enforcement pagination continues within and beyond the captured first page without claiming completeness", async () => {
  // The unavailable sixth captured row is represented only by a synthetic pagination fixture.
  const sixth = { ...ENFORCEMENT_ROW, id: 90000000, uid: "pagination-fixture-row-6" };
  const http: HttpClient = { async request(url) {
    const page = Number(new URL(url).searchParams.get("page"));
    return response(url, enforcementSummary(page === 0 ? ENFORCEMENT_ROWS : [sixth], 6, page), "application/json");
  } };
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let call = 0; call < 3; call += 1) {
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, limit: 2, cursor }, { http });
    assert.equal(discovery.access.status, "available");
    assert.equal(discovery.records.length, 2);
    assert.equal(discovery.coverage.complete, false);
    ids.push(...discovery.records.map(({ externalId }) => externalId));
    cursor = discovery.nextCursor;
    assert.equal(Boolean(cursor), call < 2);
  }
  assert.equal(new Set(ids).size, 6);
  assert.equal(ids[0], `${ENFORCEMENT_BIN}:0:14727551`);
  assert.equal(ids[5], `${ENFORCEMENT_BIN}:0:90000000`);
});

test("enforcement rejects foreign detail responses and cancellation without a fallback lookup", async () => {
  for (const scenario of ["foreign", "cancelled"] as const) {
    let requests = 0;
    const http: HttpClient = { async request(url) {
      requests += 1;
      if (new URL(url).pathname.endsWith("/detail")) return response(url.replace("aisoip.adilet.gov.kz", "example.com"), ENFORCEMENT_DETAIL, "application/json");
      return response(url, enforcementSummary(), "application/json");
    } };
    const discovery = await enforcementAdapter.discover({ externalIds: { bin: ENFORCEMENT_BIN }, limit: 1 }, { http });
    const controller = new AbortController();
    if (scenario === "cancelled") controller.abort();
    const fetched = await enforcementAdapter.fetch(discovery.records[0]!, { http, signal: controller.signal });
    assert.equal(fetched.access.status, "error");
    assert.equal(fetched.document, undefined);
    assert.equal(requests, scenario === "cancelled" ? 1 : 2);
  }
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
  let resultMessage = "Запрос обработан успешно";
  const http: HttpClient = { async request(url) {
    const query = new URL(url);
    assert.equal(query.origin, "https://map.gov4c.kz");
    assert.equal(query.pathname, "/egkn/rest/cabinet/checkUl");
    assert.equal(query.searchParams.get("bin"), BIN);
    return response(url, { organization: 'ТОО "Mercury Construction"', organizationKz: '"Mercury Construction" ЖШС', resultCode: "1", resultMessage, phone: "+77771112233", iin: "000101300001" }, "application/json");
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
  assert.equal(normalized.metadata.status, null);
  assert.equal(normalized.dates.length, 0);
  assert.doesNotMatch(JSON.stringify(normalized), /7771112233|000101300001/);
  resultMessage = "Сервис завершил обработку";
  const repeated = await gov4cLegalAdapter.discover({ externalIds: { bin: BIN }, target: TARGET, limit: 1 }, { http });
  const refreshed = await gov4cLegalAdapter.normalize(await gov4cLegalAdapter.fetch(repeated.records[0]!, { http }));
  assert.notEqual(refreshed.rawHash, normalized.rawHash, 'The original response remains archived exactly');
  assert.equal(refreshed.significantHash, normalized.significantHash, 'Service messages cannot create a new company fact or report version');
  assert.equal(refreshed.text, normalized.text, 'Company evidence must not depend on protocol success wording');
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
