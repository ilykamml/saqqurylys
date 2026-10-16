import test from "node:test";
import assert from "node:assert/strict";
import { telegramPreviewAdapter } from "./adapters/telegram.js";
import type { ConnectorContext, HttpClient, HttpResult, SourceTarget } from "./types.js";

const fetchedAt = "2026-10-15T09:00:00Z";
const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };

function preview(channel: string, ids: number[], query = "", before?: number, messages?: Record<number, string>): string {
  return `<form class="tgme_header_search_form"><input name="q" value="${query}"></form><section class="tgme_channel_history">${ids.map((id) => `
    <div class="tgme_widget_message" data-post="${channel}/${id}">
      <a class="tgme_widget_message_author_name">Публичный канал</a><span class="tgme_widget_message_from_author">Автор</span>
      <div class="tgme_widget_message_text">${messages?.[id] ?? 'ЖК Сынақ. Условия покупки <a href="https://example.com/project">Подробнее</a>'}</div>
      <div class="tgme_widget_message_forwarded_from"><a href="https://t.me/originalchannel/50">Исходный канал</a></div>
      <a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/photo-${id}.jpg')"></a>
      <time datetime="2026-10-02T10:00:00+00:00"></time><span class="tgme_widget_message_views">999</span>
    </div>`).join("")}${before ? `<a class="tme_messages_more" href="/s/${channel}?q=${query}&before=${before}"></a>` : ""}</section>`;
}

function telegramHttp(response: (url: URL) => string | HttpResult, requests: string[]): HttpClient {
  return { async request(value) {
    requests.push(value);
    const url = new URL(value);
    const result = response(url);
    if (typeof result !== "string") return result;
    return { access: { status: "available", message: "OK", checkedAt: fetchedAt }, document: { url: value, requestedUrl: value, contentType: url.hostname === "www.bing.com" ? "application/rss+xml" : "text/html", fetchedAt, status: 200,
      headers: {}, body: new TextEncoder().encode(result) } };
  } };
}

function discoveryHttp(channels: () => string[], response: (url: URL) => string | HttpResult, requests: string[]): HttpClient {
  return telegramHttp(url => {
    if (url.hostname === "www.bing.com") {
      const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
      return `<rss version="2.0"><channel><title>Search</title>${channels().map(value => `<item><title>ЖК Сынақ в Астане — кандидат из индекса</title><link>${xml(value)}</link><description>Цена 999999 тг; текст индекса не является публикацией.</description></item>`).join("")}</channel></rss>`;
    }
    if (url.hostname === "search.seznam.cz") return "<title>Seznam.cz</title><h3>Bohužel jsem nic nenašel</h3>";
    assert.equal(url.hostname, "t.me");
    return response(url);
  }, requests);
}

test("configured Telegram search pages newest records without gaps and queued snapshots retain target, text, dates and sources", async () => {
  const requests: string[] = [];
  const http = telegramHttp((url) => url.searchParams.get("before") === "13" ? preview("testchannel", [11, 12], "Сынақ") : preview("testchannel", [12, 13, 14], "Сынақ", 12), requests);
  const context: ConnectorContext = { http, permissions: { automatedCollection: true }, settings: { channels: ["testchannel"], query: "Сынақ" } };
  const first = await telegramPreviewAdapter.discover({ limit: 2, target }, context);
  assert.equal(first.access.status, "available");
  assert.deepEqual(first.records.map((record) => record.externalId), ["testchannel/13", "testchannel/14"]);
  assert.equal(new URL(requests[0]!).searchParams.get("q"), "Сынақ");
  assert.ok(first.nextCursor);
  const second = await telegramPreviewAdapter.discover({ limit: 2, target, cursor: first.nextCursor }, context);
  assert.equal(new URL(requests[1]!).searchParams.get("before"), "13");
  assert.deepEqual(second.records.map((record) => record.externalId), ["testchannel/11", "testchannel/12"]);
  assert.equal(second.nextCursor, undefined);
  const retained = await telegramPreviewAdapter.fetch(first.records[0]!, { ...context, http: { async request() { throw new Error("Queued snapshot must not refetch"); } } });
  assert.equal(retained.access.status, "available");
  assert.equal(retained.document, first.records[0]!.document);
  assert.deepEqual(retained.record.data?.target, target);
  const normalized = await telegramPreviewAdapter.normalize(retained, context);
  assert.equal(normalized.text, "ЖК Сынақ. Условия покупки Подробнее");
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.identity?.subject, null);
  assert.equal(normalized.dates.find((date) => date.kind === "published_at")?.value, "2026-10-02T10:00:00.000Z");
  assert.equal(normalized.metadata.author, "Автор");
  assert.equal(normalized.metadata.channelName, "Публичный канал");
  assert.deepEqual(normalized.metadata.destinationUrls, ["https://example.com/project"]);
  assert.deepEqual(normalized.metadata.forwardedFrom, { url: "https://t.me/originalchannel/50", name: "Исходный канал" });
  assert.deepEqual(normalized.metadata.media, [{ type: "image", url: "https://cdn4.telesco.pe/photo-13.jpg" }]);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.equal(normalized.metadata.publicFactsPermitted, undefined);
  assert.equal((await telegramPreviewAdapter.discover({ cursor: first.nextCursor, query: "Другой" }, context)).access.status, "error");
  assert.equal(requests.length, 2);
});

test("Telegram configured channels advance after a source-confirmed empty search, never a generic landing page", async () => {
  const requests: string[] = [];
  const http = telegramHttp((url) => url.pathname.endsWith("firstchannel") ? '<form class="tgme_header_search_form"><input name="q" value="PARK"></form><section class="tgme_channel_history"><div class="tme_no_messages_found">No posts found</div></section>' : preview("secondchannel", [12], "PARK"), requests);
  const context: ConnectorContext = { http, settings: { channels: ["firstchannel", "secondchannel"] }, permissions: { automatedCollection: true } };
  const first = await telegramPreviewAdapter.discover({ query: "PARK", target }, context);
  assert.equal(first.access.status, "available");
  assert.equal(first.records.length, 0);
  assert.match(first.access.message, /полнота истории не установлена/);
  const second = await telegramPreviewAdapter.discover({ query: "PARK", target, cursor: first.nextCursor }, context);
  assert.equal(second.access.status, "available");
  assert.equal(second.records[0]!.externalId, "secondchannel/12");
  assert.equal(new URL(requests[1]!).pathname, "/s/secondchannel");
  assert.equal((await telegramPreviewAdapter.discover({ externalIds: { channel: "otherchannel" } }, context)).access.status, "error");
  const generic = telegramHttp(() => "<main>If you have Telegram, you can join this channel.</main>", []);
  assert.equal((await telegramPreviewAdapter.discover({}, { ...context, http: generic })).access.status, "needs_user_action");
});

test("Telegram source denial and changed query are not empty success, and saved message identity is validated", async () => {
  const context: ConnectorContext = { settings: { channels: ["testchannel"] }, permissions: { automatedCollection: true }, http: {
    async request() { return { access: { status: "forbidden", message: "HTTP 403", httpStatus: 403, checkedAt: fetchedAt } }; },
  } };
  assert.equal((await telegramPreviewAdapter.discover({}, context)).access.status, "forbidden");
  context.http = telegramHttp(() => preview("testchannel", [12], "Different"), []);
  assert.equal((await telegramPreviewAdapter.discover({ query: "PARK" }, context)).access.status, "needs_user_action");
  context.http = telegramHttp(() => preview("testchannel", [12]), []);
  const result = await telegramPreviewAdapter.discover({ target }, context);
  const changed = { ...result.records[0]!, externalId: "testchannel/99" };
  assert.equal((await telegramPreviewAdapter.fetch(changed, context)).access.status, "error");
  await assert.rejects(telegramPreviewAdapter.normalize({ access: result.access, record: changed, document: changed.document }, context), /identity/);
  assert.equal((await telegramPreviewAdapter.discover({ query: "PARK" }, { permissions: { automatedCollection: true } })).access.status, "needs_configuration");
});

test("automatic Telegram discovery uses bounded target queries and persists the discovered channel order through before and channel cursors", async () => {
  const requests: string[] = [];
  const legalTarget: SourceTarget = { ...target, developerNames: ["ТОО «Новый Дом»"] };
  let indexUrls = ["https://t.me/discoveredone/14", "https://t.me/s/discoveredtwo", "https://t.me/s/DISCOVEREDONE?before=10"];
  const http = discoveryHttp(() => indexUrls, url => {
    const channel = url.pathname.split("/").at(-1)!;
    if (channel === "discoveredtwo") return preview(channel, [7], "Сынақ");
    return url.searchParams.get("before") === "13" ? preview(channel, [11, 12], "Сынақ") : preview(channel, [12, 13, 14], "Сынақ", 12);
  }, requests);
  const context: ConnectorContext = { http, permissions: { automatedCollection: true, aiUse: true }, settings: { channels: [], publicFacts: true } };
  const first = await telegramPreviewAdapter.discover({ target: legalTarget, limit: 2 }, context);
  assert.equal(first.access.status, "available");
  assert.deepEqual(first.records.map(record => record.externalId), ["discoveredone/13", "discoveredone/14"]);
  assert.ok(first.nextCursor);
  const saved = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString("utf8")) as { channels: string[]; before: string };
  assert.deepEqual(saved.channels, ["discoveredone", "discoveredtwo"]);
  assert.equal(saved.before, "13");
  assert.ok(first.nextCursor.length <= 1_024);
  const indexQueries = requests.filter(value => new URL(value).hostname === "www.bing.com").map(value => new URL(value).searchParams.get("q")!);
  assert.equal(indexQueries.length, 2);
  assert.ok(indexQueries.every(value => value.includes("site:t.me") && value.includes("Сынақ") && value.includes("Астана")));
  assert.ok(indexQueries[1]!.includes("Новый Дом"));
  assert.equal(new URL(requests.at(-1)!).searchParams.get("q"), "Сынақ");
  const firstNormalized = await telegramPreviewAdapter.normalize(await telegramPreviewAdapter.fetch(first.records[0]!, context), context);
  assert.equal(firstNormalized.text, "ЖК Сынақ. Условия покупки Подробнее");
  assert.equal(firstNormalized.identity?.status, "ambiguous", "Neither the index's city nor its price confirms the post's identity");
  assert.equal(firstNormalized.identity?.subject, null);
  assert.equal(firstNormalized.metadata.aiUsePermitted, true);
  assert.equal(firstNormalized.metadata.automaticDiscovery, true);
  assert.equal(firstNormalized.metadata.indexSnippetsAreEvidence, false);
  assert.equal(firstNormalized.metadata.sourceDomainStatus, "not_verified_official");
  assert.equal(firstNormalized.metadata.publicFactsPermitted, undefined);
  assert.equal(firstNormalized.metadata.rawPublicDisplay, false);
  assert.equal(firstNormalized.imageCandidates?.[0]?.url, "https://cdn4.telesco.pe/photo-13.jpg");
  assert.deepEqual(firstNormalized.metadata.forwardedFrom, { url: "https://t.me/originalchannel/50", name: "Исходный канал" });
  indexUrls = ["https://t.me/changedorder", "https://t.me/discoveredtwo", "https://t.me/discoveredone"];
  const requestCount = requests.length;
  const second = await telegramPreviewAdapter.discover({ target: legalTarget, limit: 2, cursor: first.nextCursor }, context);
  assert.equal(requests.length, requestCount + 1, "Resumption never re-queries a changing index");
  assert.equal(new URL(requests.at(-1)!).pathname, "/s/discoveredone");
  assert.equal(new URL(requests.at(-1)!).searchParams.get("before"), "13");
  assert.deepEqual(second.records.map(record => record.externalId), ["discoveredone/11", "discoveredone/12"]);
  const third = await telegramPreviewAdapter.discover({ target: legalTarget, cursor: second.nextCursor }, context);
  assert.deepEqual(third.records.map(record => record.externalId), ["discoveredtwo/7"]);
  assert.equal(third.nextCursor, undefined);
  const afterPages = requests.length;
  for (const changedTarget of [{ ...legalTarget, city: "Алматы" }, { ...legalTarget, projectId: "other-project" }]) {
    assert.equal((await telegramPreviewAdapter.discover({ target: changedTarget, cursor: first.nextCursor }, context)).access.status, "error");
  }
  assert.equal((await telegramPreviewAdapter.discover({ target: legalTarget, query: "Другой", cursor: first.nextCursor }, context)).access.status, "error");
  const invalidChannels = Buffer.from(JSON.stringify({ ...saved, channels: ["https://t.me/+invite"] })).toString("base64url");
  assert.equal((await telegramPreviewAdapter.discover({ target: legalTarget, cursor: invalidChannels }, context)).access.status, "error");
  assert.equal(requests.length, afterPages);
});

test("automatic discovery admits at most five public channels and never follows index invite, private or non-Telegram redirect URLs", async () => {
  const requests: string[] = [];
  const hits = ["https://t.me/+privateinvite", "https://t.me/joinchat/secret", "https://t.me/joinchat", "https://t.me/c/1234/12",
    ...["publicone", "publictwo", "publicthree", "publicfour", "publicfive", "publicsix"].map(channel => `https://t.me/${channel}/12`),
    "https://t.me/share/url?url=https://example.com", "https://t.me/iv?url=https://example.com", "https://t.me.evil.example/trapchannel",
    "https://example.com/redirect?url=https://t.me/redirectedchannel", "http://t.me/insecurechannel"];
  const http = discoveryHttp(() => hits, url => preview(url.pathname.split("/").at(-1)!, [12], "Сынақ", 10), requests);
  const result = await telegramPreviewAdapter.discover({ target }, { http, settings: { channels: [] }, permissions: { automatedCollection: true } });
  assert.equal(result.access.status, "available");
  assert.equal(result.records[0]!.externalId, "publicone/12");
  const saved = JSON.parse(Buffer.from(result.nextCursor!, "base64url").toString("utf8")) as { channels: string[] };
  assert.deepEqual(saved.channels, ["publicone", "publictwo", "publicthree", "publicfour", "publicfive"]);
  assert.ok(requests.filter(value => new URL(value).hostname !== "t.me").length <= 4, "Two logical queries, with at most two free index transports each");
  assert.deepEqual(requests.filter(value => new URL(value).hostname === "t.me"), ["https://t.me/s/publicone?q=%D0%A1%D1%8B%D0%BD%D0%B0%D2%9B"]);
});

test("actual Telegram text rejects index false positives and city/name conflicts while retaining ambiguous text and unparsed image candidates", async () => {
  const requests: string[] = [];
  const http = discoveryHttp(() => ["https://t.me/s/falsepositive"], () => preview("falsepositive", [10, 11, 12, 13, 14, 15], "Сынақ", undefined, {
    10: "Новости погоды в Астане, 20 градусов.",
    11: "ЖК Сынақ в Алматы; цена 300 000 тг/м².",
    12: "ЖК Сынақтау в Астане; цена 310 000 тг/м².",
    13: "ЖК Сынақ. Цена 320 000 тг/м².",
    14: "ЖК Сынақ в Астане; цена 330 000 тг/м².",
    15: "",
  }).replaceAll("Публичный канал", "Сынақ — Астана — официальный"), requests);
  const context: ConnectorContext = { http, permissions: { automatedCollection: true } };
  const result = await telegramPreviewAdapter.discover({ target }, context);
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records.map(record => record.externalId), ["falsepositive/13", "falsepositive/14", "falsepositive/15"]);
  const normalized = await Promise.all(result.records.map(async record => telegramPreviewAdapter.normalize(await telegramPreviewAdapter.fetch(record, context), context)));
  assert.deepEqual(normalized.map(record => record.identity?.status), ["ambiguous", "matched", "ambiguous"]);
  assert.deepEqual(normalized.map(record => record.identity?.subject), [null, { type: "project", id: target.projectId }, null]);
  assert.equal(normalized[0]!.metadata.publicFactsPermitted, undefined);
  assert.equal(normalized[1]!.metadata.publicFactsPermitted, true);
  assert.equal(normalized[2]!.metadata.publicFactsPermitted, undefined);
  assert.equal(normalized[2]!.imageCandidates?.[0]?.url, "https://cdn4.telesco.pe/photo-15.jpg");
  assert.equal(normalized[2]!.metadata.publicDisplayPermitted, false);
  const unrelatedHttp = discoveryHttp(() => ["https://t.me/s/falsepositive"], () => preview("falsepositive", [10, 11], "Сынақ", 9, {
    10: "Новости погоды в Астане.",
    11: "ЖК Сынақ в Алматы; цена 300 000 тг/м².",
  }), []);
  const unrelated = await telegramPreviewAdapter.discover({ target }, { ...context, http: unrelatedHttp });
  assert.equal(unrelated.access.status, "available");
  assert.equal(unrelated.records.length, 0);
  assert.match(unrelated.access.message, /не относятся к целевому ЖК/);
  assert.ok(unrelated.nextCursor, "Filtered false positives do not discard the source's older page");
});

test("empty configured lists accept explicit public URLs, while nonempty channel restrictions and collection permissions still apply", async () => {
  const requests: string[] = [];
  const http = telegramHttp(() => preview("testchannel", [12]), requests);
  const context: ConnectorContext = { http, settings: { channels: [] }, permissions: { automatedCollection: true } };
  assert.equal((await telegramPreviewAdapter.discover({ url: "https://t.me/testchannel/12", target }, context)).access.status, "available");
  assert.equal((await telegramPreviewAdapter.discover({ externalIds: { channel: "testchannel" }, target }, context)).access.status, "available");
  assert.equal(requests.length, 2, "Explicit URLs/channels never invoke an index");
  assert.equal((await telegramPreviewAdapter.discover({ url: "https://t.me/otherchannel" }, { ...context, settings: { channels: ["testchannel"] } })).access.status, "error");
  assert.equal((await telegramPreviewAdapter.discover({ target }, { ...context, permissions: { automatedCollection: false } })).access.status, "permission_required");
  assert.equal((await telegramPreviewAdapter.discover({ url: "https://t.me/testchannel" }, { ...context, permissions: {} })).access.status, "permission_required");
  assert.equal((await telegramPreviewAdapter.discover({}, context)).access.status, "needs_configuration");
  assert.equal(requests.length, 2);
});

test("private/invite/service URLs and changed public-preview redirects never become empty Telegram success", async () => {
  const requests: string[] = [];
  const context: ConnectorContext = { http: telegramHttp(() => preview("testchannel", [12]), requests), settings: { channels: [] }, permissions: { automatedCollection: true } };
  for (const url of ["https://t.me/+invite", "https://t.me/joinchat", "https://t.me/joinchat/secret", "https://t.me/c/123/12",
    "https://t.me/share/url?url=https://example.com", "https://t.me/proxy", "https://t.me/iv?url=https://example.com", "https://t.me.evil.example/testchannel",
    "https://example.com/redirect?url=https://t.me/testchannel", "http://t.me/testchannel", "https://user:secret@t.me/testchannel"]) {
    assert.equal((await telegramPreviewAdapter.discover({ url }, context)).access.status, "error", url);
  }
  assert.equal(requests.length, 0);
  for (const redirect of ["https://t.me/+invite", "https://t.me/otherchannel", "https://example.com/testchannel", "https://t.me/s/testchannel?before=9"]) {
    const redirected: HttpClient = { async request(url) {
      return { access: { status: "available", message: "Redirected", checkedAt: fetchedAt }, document: { requestedUrl: url, url: redirect, status: 200, fetchedAt,
        contentType: "text/html", headers: {}, body: new TextEncoder().encode(preview("testchannel", [12])) } };
    } };
    const result = await telegramPreviewAdapter.discover({ url: "https://t.me/s/testchannel" }, { ...context, http: redirected });
    assert.notEqual(result.access.status, "available");
    assert.equal(result.records.length, 0);
  }
});

test("automatic discovery preserves actual preview HTTP 403 and index denials instead of empty success", async () => {
  const requests: string[] = [];
  const http = discoveryHttp(() => ["https://t.me/deniedchannel"], () => ({ access: { status: "forbidden", message: "Publisher HTTP 403", httpStatus: 403, checkedAt: fetchedAt } }), requests);
  const result = await telegramPreviewAdapter.discover({ target }, { http, settings: { channels: [] }, permissions: { automatedCollection: true } });
  assert.equal(result.access.status, "forbidden");
  assert.equal(result.access.httpStatus, 403);
  assert.equal(result.records.length, 0);
  assert.equal(new URL(requests.at(-1)!).hostname, "t.me");
  const denied: HttpClient = { async request() { return { access: { status: "forbidden", message: "Index HTTP 403", httpStatus: 403, checkedAt: fetchedAt } }; } };
  const indexDenied = await telegramPreviewAdapter.discover({ target }, { http: denied, permissions: { automatedCollection: true } });
  assert.equal(indexDenied.access.status, "forbidden");
  assert.equal(indexDenied.records.length, 0);
});

test("Telegram projects only actual target-scoped numeric facts and institutional participants, without raw narrative, contacts, media or AI parsing", async () => {
  const requests: string[] = [];
  const message = "ЖК Сынақ в Астане.<br>Цена от 420 000 тг/м²; первоначальный взнос 20%; 12 этажей, 240 квартир, площадь 56,5 м².<br>Сдача 4 квартал 2027.<br>Застройщик ТОО «Новый Дом», БИН 240140001234.<br>Неповторимый авторский рассказ о мечте и уюте.<br>Телефон +7 701 123 45 67, ИИН 990101300123, почта sales@example.com.";
  const context: ConnectorContext = { http: telegramHttp(() => preview("testchannel", [12], "", undefined, { 12: message }), requests),
    settings: { channels: [] }, permissions: { automatedCollection: true, aiUse: false, publicDisplay: false } };
  const result = await telegramPreviewAdapter.discover({ target, url: "https://t.me/testchannel/12" }, context);
  const fetched = await telegramPreviewAdapter.fetch(result.records[0]!, context);
  const normalized = await telegramPreviewAdapter.normalize(fetched, { ...context, http: { async request() { throw new Error("Normalization is programmatic and must not request an AI or source endpoint"); } } });
  assert.equal(normalized.identity?.status, "matched");
  assert.ok(normalized.text.includes("Неповторимый авторский рассказ"));
  assert.ok(normalized.text.includes("+7 701 123 45 67"), "Actual post text remains available privately for semantic review");
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  const projection = normalized.metadata.publicProjection as { kind: string; text: string; basis: string; sourceUrl: string; provenance: { sourceUrl: string; locator: string; quote?: string }[] };
  assert.equal(projection.kind, "facts");
  assert.equal(projection.sourceUrl, "https://t.me/testchannel/12");
  assert.ok(projection.basis);
  const facts = JSON.parse(projection.text) as { commercial: { kind: string; value: number; unit: string }[]; building: { kind: string; value: number; provenance: { sourceUrl: string; quote: string } }[];
    participants: { name: string; bin: string; role: string }[]; dates: { kind: string; value: string }[] };
  assert.ok(facts.commercial.some(fact => fact.kind === "price" && fact.value === 420_000 && fact.unit === "KZT/m2"));
  assert.ok(facts.commercial.some(fact => fact.kind === "первоначальный взнос" && fact.value === 20 && fact.unit === "%"));
  assert.deepEqual(facts.building.map(fact => [fact.kind, fact.value]), [["floors", 12], ["apartments", 240], ["area", 56.5]]);
  assert.ok(facts.participants.some(participant => participant.name === "ТОО «Новый Дом»" && participant.bin === "240140001234" && participant.role === "developer"));
  assert.ok(facts.dates.some(date => date.kind === "planned_completion" && date.value === "2027-Q4"));
  assert.ok(projection.provenance.length >= 6);
  assert.ok(projection.provenance.every(entry => entry.sourceUrl === normalized.url && entry.locator.length > 0));
  assert.ok(projection.provenance.every(entry => !entry.quote || normalized.text.includes(entry.quote)));
  for (const privateValue of ["Неповторимый", "+7 701", "990101300123", "sales@example.com", "cdn4.telesco.pe", "Автор"]) {
    assert.ok(!JSON.stringify(projection).includes(privateValue), privateValue);
  }
  assert.equal(requests.length, 1);
});

test("Telegram fact projection excludes other project sections and keeps narrative-only, contact-only and unconfirmed posts private", async () => {
  const message = "ЖК Сынақ в Астане. Цена 420 000 тг/м².<br><br>ЖК Өзге в Алматы. Цена 900 000 тг/м²; 30 этажей; сдача 4 квартал 2030.<br>Застройщик ТОО «Чужой Дом», БИН 240140009999.";
  const context: ConnectorContext = { settings: { channels: ["testchannel"] }, permissions: { automatedCollection: true } };
  const normalizedFor = async (text: string) => {
    const current = { ...context, http: telegramHttp(() => preview("testchannel", [12], "", undefined, { 12: text }), []) };
    const result = await telegramPreviewAdapter.discover({ target }, current);
    return telegramPreviewAdapter.normalize(await telegramPreviewAdapter.fetch(result.records[0]!, current), current);
  };
  const scoped = await normalizedFor(message);
  assert.equal(scoped.identity?.status, "matched");
  const projection = scoped.metadata.publicProjection as { text: string };
  assert.ok(projection.text.includes("420000"));
  for (const unrelated of ["900000", "2030", "Чужой Дом", "240140009999"]) assert.ok(!projection.text.includes(unrelated));
  for (const text of ["ЖК Сынақ в Астане. Уютный двор и авторская история.",
    "ЖК Сынақ в Астане. Телефон +7 701 123 45 67, ИИН 990101300123; sales@example.com.",
    "ЖК Сынақ в Астане. День рождения автора 12.10.1990.",
    "ЖК Сынақ. Цена 420 000 тг/м²; 12 этажей."]) {
    const privatePost = await normalizedFor(text);
    assert.equal(privatePost.metadata.publicFactsPermitted, undefined);
    assert.equal(privatePost.metadata.publicProjection, undefined);
    assert.equal(privatePost.metadata.rawPublicDisplay, false);
    assert.equal(privatePost.metadata.publicDisplayPermitted, false);
  }
});

test("portal/channel city chrome and a flight destination do not turn a namesake hotel post into housing evidence", async () => {
  const scope: SourceTarget = { projectId: "cedar", projectName: "Cedar Crest", city: "Оскемен" };
  const hotel = "В селе Кедровое строится эко-отель «Cedar Crest».<br>Открыт авиарейс из Оскемена.";
  const requests: string[] = [];
  const http = telegramHttp(() => preview("testchannel", [12, 13], "Cedar Crest", undefined, {
    12: hotel,
    13: `${hotel}<br><br>В Оскемене строится ЖК «Cedar Crest» на 180 квартир.`,
  }).replaceAll("Публичный канал", "Новости Оскемена"), requests);
  const context: ConnectorContext = { http, permissions: { automatedCollection: true }, settings: { channels: ["testchannel"] } };
  const discovered = await telegramPreviewAdapter.discover({ target: scope }, context);
  assert.deepEqual(discovered.records.map(record => record.externalId), ["testchannel/13"]);
  const fetched = await telegramPreviewAdapter.fetch(discovered.records[0]!, context);
  const normalized = await telegramPreviewAdapter.normalize(fetched, context);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: scope.projectId });
  assert.match(normalized.text, /эко-отель «Cedar Crest»/u, "The genuine mixed publication remains intact");
});
