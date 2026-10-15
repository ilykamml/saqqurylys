import test from "node:test";
import assert from "node:assert/strict";
import { publicWebSearchAdapter, projectDocumentsAdapter } from "./adapters/public-web.js";
import type { ConnectorContext, HttpClient, HttpRequestOptions, HttpResult, SourceTarget } from "./types.js";
import { prepareSourcePublication } from "../../db/src/publication.js";
import { createSources } from "../../domain/src/sources.js";
import { createConnectorContext } from "../../../apps/collector/src/context.js";

const fetchedAt = "2026-10-15T13:00:00Z";
const target: SourceTarget = { projectId: "project-cedar", projectName: "МЖК «Cedar Meadow»", city: "Astana", address: "ул. Сауран, 17",
  companies: [{ id: "company-northern", names: ["ТОО «Northern Habitat»"], bins: ["240140001234"] },
    { id: "company-foundations", names: ["ТОО «Steppe Foundations»"], bins: ["230140005678"] }],
  developerNames: ["ТОО «Northern Habitat»"], bins: ["240140001234", "230140005678"] };
const projectUrl = "https://example.com/projects/cedar-meadow";
const projectText = "Cedar Meadow in Astana, ул. Сауран, 17. Застройщик ТОО «Northern Habitat», БИН 240140001234.";

function received(url: string, body: string | Uint8Array, contentType = "text/html"): HttpResult {
  return { access: { status: "available", message: "Received", checkedAt: fetchedAt, httpStatus: 200 }, document: {
    url, requestedUrl: url, body: typeof body === "string" ? new TextEncoder().encode(body) : body, contentType, fetchedAt, status: 200, headers: {},
  } };
}
function xml(value: string): string { return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"); }
function rss(hits: { url: string; title: string; description?: string; date?: string }[] = []): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Search</title><copyright>Index rights are separate</copyright>${hits.map(hit => `<item><title>${xml(hit.title)}</title><link>${xml(hit.url)}</link><description>${xml(hit.description ?? "")}</description>${hit.date ? `<pubDate>${xml(hit.date)}</pubDate>` : ""}</item>`).join("")}</channel></rss>`;
}
function seznam(hits: { url: string; title: string; description?: string }[]): string {
  return `<title>Search – Seznam.cz</title><div data-e-b-z="main">${hits.map((hit, index) => `<div data-e-b-n="result-${index}"><h3><a data-e-a="heading" href="${xml(hit.url)}">${xml(hit.title)}</a></h3><div data-e-b-n="snippet-${index}"><div class="e69e8d"><span>${xml(hit.description ?? "")}</span></div></div></div>`).join("")}</div>`;
}
// Organic rows and explicit empty-state structure captured from DuckDuckGo Lite.
function lite(hits: { url: string; title: string; description?: string }[] = []): string {
  if (!hits.length) return '<table><tr><td><div class="no-results"><strong>No results found for <b>query</b></strong></div></td></tr></table>';
  return `<table>${hits.map((hit, index) => `<tr><td>${index + 1}.&nbsp;</td><td><a rel="nofollow" class="result-link" href="${xml(hit.url)}">${xml(hit.title)}</a></td></tr>
    <tr><td>&nbsp;</td><td class="result-snippet">${xml(hit.description ?? "")}</td></tr>`).join("")}</table>`;
}
interface Fixture {
  duckduckgo?: (query: string, url: string) => string | HttpResult;
  bing?: (query: string, url: string) => string | HttpResult;
  seznam?: (query: string, url: string) => string | HttpResult;
  pages?: Record<string, { body: string | Uint8Array; type?: string } | HttpResult>;
}
function fixture(input: Fixture) {
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  const http: HttpClient = { async request(url, options) {
    requests.push({ url, options });
    const parsed = new URL(url);
    if (parsed.hostname === "lite.duckduckgo.com") {
      const body = options?.body;
      const query = new URLSearchParams(typeof body === "string" ? body : body ? new TextDecoder().decode(body) : "").get("q") ?? "";
      const response = input.duckduckgo?.(query, url) ?? lite();
      return typeof response === "string" ? received(url, response) : response;
    }
    if (parsed.hostname === "www.bing.com" || parsed.hostname === "search.seznam.cz") {
      const isBing = parsed.hostname === "www.bing.com";
      const response = isBing ? input.bing?.(parsed.searchParams.get("q") ?? "", url) ?? rss() :
        input.seznam?.(parsed.searchParams.get("q") ?? "", url) ?? "<title>Seznam.cz</title><h3>Bohužel jsem nic nenašel</h3>";
      return typeof response === "string" ? received(url, response, isBing ? "text/xml" : "text/html") : response;
    }
    const response = input.pages?.[url];
    if (!response) return { access: { status: "not_found", message: "HTTP 404", httpStatus: 404, checkedAt: fetchedAt } };
    return "access" in response ? response : received(url, response.body, response.type);
  } };
  return { http, requests };
}
function pdf(text: string): Uint8Array {
  const content = `BT /F1 12 Tf 36 760 Td (${text.replace(/[\\()]/gu, "\\$&")}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`];
  let value = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(value)); value += `${index + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(value);
  value += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(value);
}

test("public web deduplicates arbitrary project URLs while retaining actual Lite discovery provenance, not index documents", async () => {
  const { http, requests } = fixture({ duckduckgo: () => lite([
    { url: `${projectUrl}?utm_source=search`, title: "Cedar Meadow in Astana", description: projectText },
    { url: `${projectUrl}#gallery`, title: "Cedar Meadow", description: projectText },
  ]) });
  const discovered = await publicWebSearchAdapter.discover({ target, limit: 40 }, { http });
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(discovered.records.map(record => record.url), [projectUrl]);
  assert.equal(discovered.records[0]!.document, undefined, "Search-index markup is never passed off as a fetched project page");
  assert.deepEqual(discovered.records[0]!.data?.target, target);
  const search = discovered.records[0]!.data!.webSearch as { state: string; references: {
    provider: string; indexUrl: string; locator: string; query: string; title: string; description: string; discoveredAt: string;
  }[] };
  assert.equal(search.state, "candidate");
  assert.ok(search.references.length > 1, "Deduplication retains the real discovery URLs/locators for each hit");
  for (const reference of search.references) {
    assert.equal(reference.provider, "duckduckgo-lite");
    assert.equal(reference.indexUrl, "https://lite.duckduckgo.com/lite/");
    assert.match(reference.locator, /^html:a\.result-link:\d+$/u);
    assert.equal(reference.description, projectText);
    assert.equal(reference.title, "Cedar Meadow in Astana");
    assert.equal(reference.discoveredAt, fetchedAt);
    assert.ok(requests.some(request => request.url === reference.indexUrl &&
      new URLSearchParams(String(request.options?.body)).get("q") === reference.query),
      "A retained query comes from the actual POST body, not an invented URL query parameter");
  }
});

test("empty or irrelevant Bing RSS falls back to recognizable keyless Seznam results and fetches the actual target", async () => {
  const { http, requests } = fixture({ bing: () => rss([{ url: "https://example.org/hotel", title: "Unrelated hotel in Rome" }]),
    seznam: () => seznam([{ url: projectUrl, title: "Cedar Meadow — Astana", description: projectText }]),
    pages: { [projectUrl]: { body: `<title>Cedar Meadow</title><main>${projectText}</main>` } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(discovered.records.map(record => record.url), [projectUrl]);
  const fetched = await publicWebSearchAdapter.fetch(discovered.records[0]!, context);
  assert.equal(fetched.document?.url, projectUrl);
  assert.equal(requests.at(-1)?.url, projectUrl);
  assert.ok(requests.at(-1)?.options?.acceptedMediaTypes?.includes("application/pdf"));
  const normalized = await publicWebSearchAdapter.normalize(fetched, context);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
  assert.equal(normalized.metadata.textOrigin, "fetched_document");
  assert.equal(normalized.metadata.indexSnippetsAreEvidence, false);
  assert.match(String(normalized.metadata.indexUrl), /^https:\/\/search\.seznam\.cz\/\?q=/u);
  assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
});

test("Seznam missing-word controls cannot manufacture Riverside identity from the observed unrelated result", async () => {
  const unrelatedUrl = "https://mk.wikipedia.org/wiki/%D0%A8%D0%BA%D0%BE%D0%B4%D0%B0_%D0%88%D0%B5%D1%82%D0%B8";
  const description = "С. Квасини, Чешка Оскемен, Казахстан (Азиа Авто) с. Соломоново, Украина (Еурокар) Нижни, Русија (ГАЗ)";
  // Structure and controls captured from Riverside "Оскемен", not a domain-specific exclusion.
  const html = `<title>Riverside "Оскемен" – Seznam.cz</title><form><input name="q" value='Riverside "Оскемен"'></form>
    <div data-e-b-z="main"><div data-e-b-n="lUmocn~x"><div class="cfb4f6">
      <h3><a data-e-a="heading" href="${unrelatedUrl}"><span>Шкода Јети — Википедија</span></a></h3>
      <div><a data-e-a="reference" href="${unrelatedUrl}">mk.wikipedia.org/wiki/шкода_јети</a></div>
      <div data-e-b-n="meZggUn"><div class="c8774a"><div><div class="e69e8d"><span>${description}</span></div></div></div>
        <div class="c68d3c" data-e-b-n="dZmmZeX-tflTm"><span>Neobsahuje <span class="aa1c49">riverside</span></span><span>Musí obsahovat <a data-e-a="missing-word" href="/?q=%22riverside%22+%22%D0%9E%D1%81%D0%BA%D0%B5%D0%BC%D0%B5%D0%BD%22&amp;thru=missingWord">riverside</a></span></div>
      </div></div></div></div>`;
  const { http, requests } = fixture({ seznam: () => html });
  const context = { http, settings: { maxQueries: 1 } };
  const global = await publicWebSearchAdapter.discover({ query: 'Riverside "Оскемен"' }, context);
  assert.equal(global.access.status, "available", "Untargeted collection can still retain the actual index result");
  assert.deepEqual(global.records.map(record => record.url), [unrelatedUrl]);
  const search = global.records[0]!.data!.webSearch as { references: { title: string; description: string; query: string; indexUrl: string; locator: string }[] };
  assert.equal(search.references[0]!.title, "Шкода Јети — Википедија");
  assert.equal(search.references[0]!.description, description);
  assert.doesNotMatch(search.references[0]!.description, /riverside|Neobsahuje|Musí obsahovat|wikipedia/iu);
  assert.equal(search.references[0]!.query, 'Riverside "Оскемен"');
  assert.equal(new URL(search.references[0]!.indexUrl).searchParams.get("q"), 'Riverside "Оскемен"');
  assert.equal(search.references[0]!.locator, "html:h3:a[data-e-a=heading]:0");
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const discovered = await adapter.discover({ query: "Riverside", target: { projectId: "riverside", projectName: "Riverside", city: "Оскемен" } }, context);
    assert.equal(discovered.access.status, "no_coverage");
    assert.deepEqual(discovered.records, []);
    assert.equal(discovered.coverage.complete, false);
    assert.match(discovered.access.message, /отсутствие.*не установлено/iu);
  }
  assert.equal(requests.some(request => request.url === unrelatedUrl), false);
});

test("Seznam retains relevant and genuinely ambiguous named candidates, not explicitly conflicting index hits", async () => {
  const namedTarget: SourceTarget = { projectId: "riverside", projectName: "Riverside", city: "Оскемен" };
  const relevantUrl = "https://example.org/projects/riverside";
  const ambiguousUrl = "https://example.org/projects/riverside-candidate";
  const { http } = fixture({ seznam: () => seznam([
    { url: relevantUrl, title: "Riverside", description: "Riverside в Оскемене — жилой комплекс." },
    { url: ambiguousUrl, title: "Riverside", description: "Riverside — жилой комплекс. Город и адрес не указаны." },
    { url: "https://example.org/projects/other-city", title: "Riverside", description: "Riverside в Алматы." },
  ]), pages: {
    [relevantUrl]: { body: "<title>Riverside</title><main>Riverside в Оскемене — жилой комплекс.</main>" },
    [ambiguousUrl]: { body: "<title>Riverside</title><main>Riverside — жилой комплекс. Город и адрес не указаны.</main>" },
  } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target: namedTarget }, context);
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(discovered.records.map(record => record.url), [relevantUrl, ambiguousUrl]);
  const normalized = await Promise.all(discovered.records.map(async record => publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(record, context), context)));
  assert.equal(normalized[0]!.identity?.status, "matched");
  assert.deepEqual(normalized[0]!.identity?.subject, { type: "project", id: namedTarget.projectId });
  assert.equal(normalized[1]!.identity?.status, "ambiguous");
  assert.equal(normalized[1]!.identity?.subject, null);
  assert.ok(normalized[1]!.identity?.evidence.length);
  assert.ok(normalized.every(record => record.metadata.textOrigin === "fetched_document" && Array.isArray(record.metadata.searchReferences)));
});

test("both adapters search company-only legal names and BINs without requiring any residential project name", async () => {
  const companyTarget: SourceTarget = { companyId: "company-northern", city: "Astana", companies: [target.companies![0]!],
    developerNames: ["ТОО «Northern Habitat»"], bins: ["240140001234"] };
  const url = "https://example.com/about-company";
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http } = fixture({ bing: () => rss([{ url, title: "Northern Habitat", description: "БИН 240140001234" }]),
      pages: { [url]: { body: "<title>Компания</title><main>ТОО «Northern Habitat», БИН 240140001234. Astana.</main>" } } });
    const discovered = await adapter.discover({ target: companyTarget }, { http });
    assert.equal(discovered.access.status, "available");
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, { http }), { http });
    assert.equal(normalized.identity?.status, "matched");
    assert.deepEqual(normalized.identity?.subject, { type: "company", id: companyTarget.companyId });
    assert.ok(normalized.participants.some(participant => participant.bin === "240140001234"));
  }
});

test("recognized empty indexes leave document coverage incomplete without establishing absence", async () => {
  const { http } = fixture({});
  const discovered = await projectDocumentsAdapter.discover({ target }, { http });
  assert.equal(discovered.access.status, "no_coverage");
  assert.match(discovered.access.message, /отсутствие.*не установлено/iu);
  assert.equal(discovered.coverage.complete, false);
});

test("an indexed PDF is actually requested and parsed; its index snippet and date never become document facts", async () => {
  const url = "https://example.com/files/permit.pdf";
  const pdfTarget: SourceTarget = { projectId: "project-other", projectName: "Cedar Meadow", city: "Astana" };
  const { http, requests } = fixture({ bing: () => rss([{ url, title: "Cedar Meadow in Astana — permit", description: "Indexed only: cancelled on 09.09.2025", date: "Tue, 09 Sep 2025 12:00:00 GMT" }]),
    pages: { [url]: { type: "application/pdf", body: pdf("Cedar Meadow in Astana. Permit issued 02.10.2026. Actual PDF body.") } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovery = await projectDocumentsAdapter.discover({ target: pdfTarget }, context);
  assert.equal(requests.some(request => request.url === url), false, "Discovery queues the real PDF, not fabricated PDF text");
  const fetched = await projectDocumentsAdapter.fetch(discovery.records[0]!, context);
  assert.equal(requests.at(-1)?.url, url);
  assert.equal(fetched.document?.contentType, "application/pdf");
  const normalized = await projectDocumentsAdapter.normalize(fetched, context);
  assert.match(normalized.text, /Actual PDF body/u);
  assert.doesNotMatch(normalized.text, /Indexed only|cancelled|2025/u);
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.kind, "document");
  const sourceDates = normalized.metadata.unscopedMentionedDates as typeof normalized.dates;
  assert.equal(sourceDates.find(date => date.value === "2026-10-02")?.provenance.sourceUrl, url);
  assert.equal(sourceDates.find(date => date.value === "2026-10-02")?.provenance.page, 1);
  assert.equal(normalized.dates.some(date => date.value === "2026-10-02"), false,
    "A date in a separate unscoped sentence remains source metadata, not a confirmed project date");
  assert.equal(normalized.dates.some(date => date.value.includes("2025")), false);
  assert.equal(normalized.provenance[0]?.sourceUrl, url);
  const refs = normalized.metadata.searchReferences as { indexUrl: string; indexPublishedRaw: string }[];
  assert.match(refs[0]!.indexUrl, /^https:\/\/www\.bing\.com\/search\?/u);
  assert.match(refs[0]!.indexPublishedRaw, /2025/u);
});

test("document discovery inspects a bounded actual landing page, follows PDF embeds and preserves the discovery chain", async () => {
  const download = "https://example.com/download/42";
  const { http, requests } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
    pages: { [projectUrl]: { body: `<main>${projectText}<object type="application/pdf" data="/download/42" title="Разрешение на строительство"></object></main>` },
      [download]: { type: "application/octet-stream", body: pdf("Cedar Meadow in Astana. Permit dated 02.10.2026.") } } });
  const context = { http, settings: { maxQueries: 1, maxLandingPages: 1 } };
  const discovered = await projectDocumentsAdapter.discover({ target: { projectId: "cedar", projectName: "Cedar Meadow", city: "Astana" } }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(requests.filter(request => request.url === projectUrl).length, 1);
  assert.equal(requests.some(request => request.url === download), false);
  const attachment = discovered.records.find(record => record.url === download)!;
  assert.ok(attachment);
  assert.equal(attachment.kind, "document");
  assert.equal(attachment.data?.discoveredOn, projectUrl);
  assert.match(String(attachment.data?.linkLocator), /document-embed/u);
  const normalized = await projectDocumentsAdapter.normalize(await projectDocumentsAdapter.fetch(attachment, context), context);
  assert.equal(requests.filter(request => request.url === download).length, 1);
  assert.match(normalized.text, /Permit dated 02.10.2026/u);
  assert.equal(normalized.metadata.discoveredOn, projectUrl);
  assert.equal(normalized.identity?.status, "matched");
  assert.match(String(normalized.metadata.indexUrl), /^https:\/\/www\.bing\.com\/search\?/u);
});

test("a convincing index snippet cannot confirm a mismatching or untitled fetched page", async () => {
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana, ул. Сауран, 17", description: `${projectText} Разрешение от 02.10.2026.` }]),
    pages: { [projectUrl]: { body: "<main>Другой жилой комплекс в Алматы, ул. Гагарина, 88. Дата 09.09.2025.</main>" } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "unrelated");
  assert.equal(normalized.identity?.subject, null);
  assert.doesNotMatch(normalized.title, /Cedar Meadow/u);
  assert.doesNotMatch(normalized.text, /Сауран|02\.10\.2026/u);
  assert.equal(normalized.dates.length, 0, "Unrelated source dates are retained separately, not bound to this project");
  assert.equal(normalized.metadata.publicProjection, undefined);
  assert.ok(Array.isArray(normalized.metadata.unscopedMentionedDates) && normalized.metadata.unscopedMentionedDates.length > 0);
});

test("nearby accommodation references remain candidates instead of confirming the landmark's own project page", async () => {
  const samples = [
    { name: "Abu Dhabi Plaza", url: "https://www.booking.com/hotel/kz/apartamenty-vozle-abu-dhabi-plaza-levyi-bereg.cs.html",
      title: "Апартаменты возле Abu dhabi plaza левый берег., Astana",
      body: "Апартаменты возле Abu Dhabi Plaza in Astana", repeatedReference: true },
    { name: "River Lantern", url: "https://example.org/apartments/river",
      title: "Apartments near River Lantern — Astana",
      body: "River Lantern in Astana", repeatedReference: true },
    { name: "Cedar Meadow", url: "https://example.org/apartments/cedar",
      title: "Apartment in Astana", body: "Apartments next to Cedar Meadow in Astana", repeatedReference: false },
    { name: "Cedar Meadow", url: "https://example.org/apartments/neighbor",
      title: "Квартира в Astana", body: "Квартира рядом с ЖК «Cedar Meadow» в Astana", repeatedReference: false },
  ];
  for (const [index, sample] of samples.entries()) {
    const referenceTarget: SourceTarget = { projectId: `landmark-${index}`, projectName: sample.name, city: "Astana" };
    const html = `<title>${sample.title}</title><main><h1>${sample.title}</h1>
      <p>${sample.body}, цена от 45 000 тг, ввод 02.10.2029, застройщик ТОО «Neighbor Host», БИН 250140009876.</p>
      ${sample.repeatedReference ? `<p>${sample.name} in Astana — local landmark.</p>` : ""}</main>`;
    const { http } = fixture({ bing: () => rss([{ url: sample.url, title: sample.title, description: sample.body }]), pages: { [sample.url]: { body: html } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await publicWebSearchAdapter.discover({ target: referenceTarget }, context);
    assert.equal(discovered.records.length, 1, "A geographic reference can remain a discoverable candidate");
    const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.identity?.status, "ambiguous");
    assert.equal(normalized.identity?.subject, null);
    assert.ok(normalized.identity?.reasons.some(reason => reason.includes("nearby landmark")));
    assert.match(normalized.text, /45 000|250140009876/u);
    assert.equal(normalized.participants.length, 0);
    assert.equal(normalized.dates.some(date => date.kind === "planned_completion"), false);
    assert.equal(normalized.metadata.publicProjection, undefined, "The neighboring property's price is not a target project price");
    const mentionedParticipants = normalized.metadata.unscopedMentionedParticipants;
    assert.ok(Array.isArray(mentionedParticipants));
    assert.ok(mentionedParticipants.some(participant => participant && typeof participant === "object" && "bin" in participant && participant.bin === "250140009876"));
    assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  }
});

test("a genuine project remains matched while its separate nearby-accommodation references do not supply project facts", async () => {
  const html = `<title>Cedar Meadow in Astana, near completion</title><main>
    <p>Cedar Meadow in Astana, ул. Сауран, 17, застройщик ТОО «Northern Habitat», БИН 240140001234, ввод 02.10.2027, стоимость м2 - от 695 000 тг.</p>
    <p>Apartments near Cedar Meadow in Astana, ул. Сауран, 17, цена от 19 000 тг, ввод 15.12.2031.</p></main>`;
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "matched", "A relational reference elsewhere must not blacklist the real project page");
  assert.ok(normalized.dates.some(date => date.kind === "planned_completion" && date.value === "2027-10-02"));
  assert.equal(normalized.dates.some(date => date.value === "2031-12-15"), false);
  const projection = normalized.metadata.publicProjection as { text: string };
  const commercial = JSON.parse(projection.text).commercial as { value: number }[];
  assert.ok(commercial.some(fact => fact.value === 695000));
  assert.equal(commercial.some(fact => fact.value === 19000), false);
});

test("same-name projects at another street/house or construction phase remain candidates", async () => {
  const variants: { target: SourceTarget; source: string }[] = [
    { target, source: "Cedar Meadow in Astana, ул. Кунаева, 12." },
    { target, source: "Cedar Meadow in Astana, ул. Сауран, 19." },
    { target: { ...target, projectName: "Cedar Meadow очередь 2", projectAliases: ["Cedar Meadow"] }, source: "Cedar Meadow очередь 1 in Astana, ул. Сауран, 17." },
  ];
  for (const variant of variants) {
    const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
      pages: { [projectUrl]: { body: `<title>Cedar Meadow</title><main>${variant.source}</main>` } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await publicWebSearchAdapter.discover({ target: variant.target }, context);
    assert.equal(discovered.records.length, 1);
    const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
    assert.notEqual(normalized.identity?.status, "matched");
    assert.equal(normalized.identity?.subject, null);
    assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  }
});

test("CAPTCHA and HTTP blocks are not converted into successful empty search coverage or retried", async () => {
  for (const block of ["captcha", "forbidden"] as const) {
    const denied: HttpResult = { access: { status: "forbidden", message: "HTTP 403", httpStatus: 403, checkedAt: fetchedAt } };
    const challenge = (url: string) => received(url, '<form id="challenge-form" action="//duckduckgo.com/anomaly.js" method="POST"><div data-testid="anomaly-modal"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div><div class="anomaly-modal__description">Please complete the following challenge to confirm this search was made by a human.</div></div></form>');
    const restricted = (_query: string, url: string) => block === "captcha" ? challenge(url) : denied;
    const { http, requests } = fixture({ duckduckgo: restricted, bing: restricted, seznam: restricted });
    const discovered = await publicWebSearchAdapter.discover({ target }, { http });
    assert.equal(discovered.access.status, block === "captcha" ? "needs_user_action" : "forbidden");
    assert.equal(discovered.records.length, 0);
    assert.equal(discovered.coverage.complete, false);
    assert.ok(requests.length > 0);
    assert.equal(new Set(requests.map(request => request.url)).size, requests.length,
      "Each blocked index is requested only once within the discovery");
    assert.match(discovered.access.message, /отсутствие.*не установлено/iu);
  }
});

test("successful alternate search retains primary-index failure evidence rather than hiding it", async () => {
  const { http } = fixture({ duckduckgo: () => ({ access: { status: "rate_limited", message: "HTTP 429", httpStatus: 429, checkedAt: fetchedAt, retryAfterSeconds: 120 } }),
    seznam: () => seznam([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]) });
  const discovered = await publicWebSearchAdapter.discover({ target }, { http, settings: { maxQueries: 1 } });
  assert.equal(discovered.access.status, "available");
  assert.ok(discovered.coverage.limitations.some(value => value.includes("duckduckgo-lite: rate_limited")));
  const attempts = discovered.records[0]!.data!.searchAttempts as { provider: string; access: { status: string; retryAfterSeconds?: number } }[];
  const primaryFailure = attempts.find(attempt => attempt.provider === "duckduckgo-lite");
  assert.equal(primaryFailure?.access.status, "rate_limited");
  assert.equal(primaryFailure?.access.retryAfterSeconds, 120);
  assert.ok(attempts.some(attempt => attempt.provider === "seznam" && attempt.access.status === "available"));
});

test("unrecognized search markup remains an error even when other indexes explicitly return empty results", async () => {
  for (const alternates of [
    {},
    { bing: () => "<title>Search</title><main>JavaScript required</main>",
      seznam: () => "<title>Changed Search</title><main>No recognized headings in this markup</main>" },
  ]) {
    const { http } = fixture({ duckduckgo: () => "<title>Search</title><main>JavaScript required</main>", ...alternates });
    const discovered = await projectDocumentsAdapter.discover({ target }, { http });
    assert.equal(discovered.access.status, "error");
    assert.equal(discovered.records.length, 0);
    assert.equal(discovered.coverage.complete, false);
    assert.ok(discovered.coverage.limitations.some(value => value.includes("duckduckgo-lite: error")));
  }
});

test("blocked target fetch exposes its real access state and cannot normalize the index snippet instead", async () => {
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
    pages: { [projectUrl]: { access: { status: "rate_limited", message: "HTTP 429", httpStatus: 429, checkedAt: fetchedAt } } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const fetched = await publicWebSearchAdapter.fetch(discovered.records[0]!, context);
  assert.equal(fetched.access.status, "rate_limited");
  assert.equal(fetched.document, undefined);
  await assert.rejects(publicWebSearchAdapter.normalize(fetched, context), /Cannot normalize source access state rate_limited/u);
});

test("source dates, authors, images and project/document links are extracted but full-text rights are not invented", async () => {
  const html = `<title>Cedar Meadow</title><meta name="author" content="Source Author"><meta property="og:image" content="https://example.com/images/cedar.jpg">
    <main><p>${projectText} Самый красивый дом! Телефон +7 777 111 22 33. ИИН 000101300001.</p>
    <p>Cedar Meadow in Astana, ул. Сауран, 17, стоимость м2 - от 695 000 тг. Первоначальный взнос: 30%.</p>
    <time itemprop="datePublished" datetime="2026-10-02">2 октября 2026</time><a href="/permits/current.pdf">Разрешение</a><a href="/projects/cedar-meadow/details">Страница проекта</a></main>`;
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
  const context: ConnectorContext = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.deepEqual(normalized.metadata.authors, ["Source Author"]);
  assert.ok(normalized.dates.some(date => date.kind === "published_at" && date.value === "2026-10-02" && date.provenance.sourceUrl === projectUrl));
  assert.ok(normalized.imageCandidates?.some(image => image.url === "https://example.com/images/cedar.jpg"));
  const documentLinks = normalized.metadata.documentLinks;
  const projectLinks = normalized.metadata.projectLinks;
  assert.ok(Array.isArray(documentLinks) && documentLinks.some(link => link && typeof link === "object" && "url" in link && link.url === "https://example.com/permits/current.pdf"));
  assert.ok(Array.isArray(projectLinks) && projectLinks.some(link => link && typeof link === "object" && "url" in link && typeof link.url === "string" && link.url.endsWith("/details")));
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.equal(normalized.metadata.publisherRights, "not_confirmed");
  assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  const projection = normalized.metadata.publicProjection as { kind: string; text: string };
  assert.equal(projection.kind, "facts");
  assert.equal(normalized.metadata.publicFactsPermitted, true, "Useful source commercial/participant facts keep the existing factual projection");
  assert.doesNotMatch(projection.text, /Самый красивый дом|777 111|000101300001|Source Author/u);
  assert.ok(JSON.parse(projection.text).commercial.some((fact: { value: number; unit: string }) => fact.value === 695000 && fact.unit === "KZT/m2"));
});

test("a matched project on a multi-project page promotes only its scoped construction facts and retains the rest as source metadata", async () => {
  const html = `<title>Проекты компании</title><main>
    <section><h2>Cedar Meadow</h2><p>Cedar Meadow in Astana, ул. Сауран, 17, застройщик ТОО «Northern Habitat», БИН 240140001234, ввод 02.10.2027.</p></section>
    <section><h2>River Quarter in Astana</h2><p>Застройщик ТОО «Other Habitat», БИН 250140009876.</p>
    <p>Ввод <time datetime="2030-12-15">15.12.2030</time>, стоимость м2 - от 999 999 тг.</p></section></main>`;
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
  assert.equal(normalized.metadata.factScope, "matched_project_text_spans");
  assert.match(normalized.text, /River Quarter|Other Habitat|250140009876|15\.12\.2030/u);
  const ownDate = normalized.dates.find(date => date.kind === "planned_completion" && date.value === "2027-10-02");
  assert.ok(ownDate, "An explicitly target-scoped handover date remains usable");
  assert.ok(normalized.participants.some(participant => participant.role === "developer" && participant.bin === "240140001234"));
  assert.equal(normalized.dates.some(date => date.value === "2030-12-15"), false);
  assert.equal(normalized.participants.some(participant => participant.bin === "250140009876" || participant.name?.includes("Other Habitat")), false);
  const sourceDates = normalized.metadata.unscopedMentionedDates as typeof normalized.dates;
  const sourceParticipants = normalized.metadata.unscopedMentionedParticipants as typeof normalized.participants;
  assert.ok(sourceDates.some(date => date.kind === "planned_completion" && date.value === "2030-12-15"));
  assert.ok(sourceDates.some(date => date.kind === "source_date" && date.value === "2030-12-15"));
  assert.ok(sourceParticipants.some(participant => participant.role === "developer" && participant.bin === "250140009876"));
  assert.deepEqual(ownDate.provenance, sourceDates.find(date => date.kind === "planned_completion" && date.value === "2027-10-02")?.provenance,
    "Scoped extraction preserves the real source page and locator");
  const projection = normalized.metadata.publicProjection as { text: string };
  assert.doesNotMatch(projection.text, /Other Habitat|250140009876|2030-12-15|999999/u);
});

test("one fetched multi-project document keeps capture significance while each target receives only its own public facts", async () => {
  const other: SourceTarget = { projectId: "river-quarter", projectName: "River Quarter", city: "Astana", address: "ул. Туран, 9" };
  const html = `<title>Проекты компании</title><main>
    <p>Cedar Meadow in Astana, ул. Сауран, 17, застройщик ТОО «Northern Habitat», БИН 240140001234, плановый ввод 02.10.2027.</p>
    <p>River Quarter in Astana, ул. Туран, 9, застройщик ТОО «Other Habitat», БИН 250140009876, плановый ввод 15.12.2030.</p></main>`;
  const source = createSources().find(source => source.id === "public-web-search")!;
  const context = createConnectorContext(source);
  const document = received(projectUrl, html).document!;
  const normalize = (scope: SourceTarget, body = document.body) => publicWebSearchAdapter.normalize({
    access: { status: "available", message: "Same fetched source, different query", checkedAt: fetchedAt },
    record: { externalId: projectUrl, url: projectUrl, data: { target: scope } }, document: { ...document, body },
  }, context);
  const first = await normalize(target);
  const second = await normalize(other);
  assert.equal(first.identity?.status, "matched");
  assert.equal(second.identity?.status, "matched");
  assert.equal(first.rawHash, second.rawHash);
  assert.equal(first.significantHash, second.significantHash);
  assert.equal(first.text, second.text, "Changing the query target never rewrites the captured source text");
  const firstPublic = prepareSourcePublication(source, first);
  const secondPublic = prepareSourcePublication(source, second);
  assert.ok(firstPublic);
  assert.ok(secondPublic);
  assert.match(firstPublic.text, /240140001234/u);
  assert.match(firstPublic.text, /2027-10-02/u);
  assert.doesNotMatch(firstPublic.text, /250140009876|2030-12-15/u);
  assert.match(secondPublic.text, /250140009876/u);
  assert.match(secondPublic.text, /2030-12-15/u);
  assert.doesNotMatch(secondPublic.text, /240140001234|2027-10-02/u);
  const changed = await normalize(target, new TextEncoder().encode(html.replace("15.12.2030", "15.12.2031")));
  assert.notEqual(changed.rawHash, first.rawHash);
  assert.notEqual(changed.significantHash, first.significantHash, "A real change outside the current target's fact scope is still a source revision");
  assert.deepEqual(changed.dates, first.dates);
  assert.deepEqual(changed.participants, first.participants);
});

test("unqualified handover time is source_date, and only explicit publication/modification semantics determine document dates", async () => {
  const html = `<title>Даты проекта</title><main><p>${projectText}</p>
    <p>Планируемый ввод <time datetime="2028-12-01">01.12.2028</time></p>
    <time itemprop="datePublished" datetime="2026-10-02">Опубликовано</time>
    <time pubdate>03.10.2026</time>
    <time itemprop="dateModified" datetime="2026-10-04">Обновлено</time></main>`;
  const { http } = fixture({ pages: { [projectUrl]: { body: html } } });
  const discovered = await publicWebSearchAdapter.discover({ url: projectUrl }, { http });
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, { http }), { http });
  assert.ok(normalized.dates.some(date => date.value === "2028-12-01" && date.kind === "source_date"));
  assert.equal(normalized.dates.some(date => date.value === "2028-12-01" && date.kind === "published_at"), false);
  assert.ok(normalized.dates.some(date => date.value === "2026-10-02" && date.kind === "published_at"));
  assert.ok(normalized.dates.some(date => date.value === "2026-10-03" && date.kind === "published_at"));
  assert.ok(normalized.dates.some(date => date.value === "2026-10-04" && date.kind === "updated_at"));
  assert.equal(normalized.dates.some(date => date.value === "2026-10-04" && date.kind === "published_at"), false);
});

test("private target URLs are rejected before even an injected transport is called", async () => {
  let calls = 0;
  const http: HttpClient = { async request() { calls += 1; throw new Error("Must not request a private target"); } };
  const fetched = await publicWebSearchAdapter.fetch({ externalId: "private", url: "http://127.0.0.1/permit.pdf", kind: "document" }, { http });
  assert.equal(fetched.access.status, "error");
  assert.equal(calls, 0);
});

test("a full readable article remains available with ancillary contact and footer newsletter CAPTCHA widgets", async () => {
  const html = `<title>Cedar Meadow — project article</title><article><h1>Cedar Meadow in Astana</h1>
    <p>${projectText}</p><p>Подробное описание проекта и строительной площадки. Материал доступен целиком без отправки формы.</p>
    <form action="/contact"><label>Please verify that you are human before sending a message.</label><div class="g-recaptcha" data-sitekey="public-test-site-key"></div><button>Send</button></form>
    </article><footer><form action="/newsletter"><p>Confirm you are a human before subscribing.</p>
    <div for="captcha"><div class="g-recaptcha" data-sitekey="public-test-site-key"></div><small id="captcha"></small></div>
    <div class="submit-button-container"><button>Subscribe</button></div></form></footer>`;
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await adapter.discover({ target }, context);
    const record = discovered.records.find(candidate => candidate.url === projectUrl)!;
    assert.ok(record);
    const fetched = await adapter.fetch(record, context);
    assert.equal(fetched.access.status, "available", "An ancillary form widget is not an article access gate");
    assert.ok(fetched.document);
    const normalized = await adapter.normalize(fetched, context);
    assert.match(normalized.text, /Материал доступен целиком/u);
    assert.doesNotMatch(normalized.text, /verify that you are human|before subscribing/u);
    assert.equal(normalized.identity?.status, "matched");
  }
});

test("standalone CAPTCHA widgets and genuine challenge forms or visible gates remain unavailable without a bypass", async () => {
  const gates = [
    '<title>Access check</title><form><p>Please verify that you are human</p><div class="g-recaptcha"></div><small id="captcha"></small></form>',
    '<title>Continue</title><main><p>Please verify that you are human before accessing the page.</p><div class="g-recaptcha"></div></main>',
    `<title>Project article</title><article><p>${projectText}</p><form id="challenge-form"><div class="g-recaptcha"></div></form></article>`,
  ];
  for (const html of gates) {
    const { http } = fixture({ pages: { [projectUrl]: { body: html } } });
    const fetched = await publicWebSearchAdapter.fetch({ externalId: "access-gate", url: projectUrl, kind: "project" }, { http });
    assert.equal(fetched.access.status, "needs_user_action");
    assert.equal(fetched.document, undefined);
  }
});

test("consumer publishes a useful verified attributed quotation instead of only a rich article's modification date", async () => {
  const articleTarget: SourceTarget = { projectId: "article-cedar", projectName: 'МЖК «Cedar Meadow»', city: "Astana" };
  const opening = "Cedar Meadow is a mixed-use residential project in Astana with 568 apartments and shared pedestrian courtyards.";
  const title = "Cedar Meadow mixed-use development, Astana";
  const paragraphs = Array.from({ length: 14 }, () => "<p>The design separates residential entrances from public circulation and provides sheltered routes between shared spaces.</p>").join("");
  const { http, requests } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow — index candidate",
    description: `${opening} INDEX_ONLY_FORECAST: guaranteed handover in 2029.` }]), pages: { [projectUrl]: {
    body: `<title>${title}</title><meta name="author" content="Source Author"><article><p>${opening}</p>${paragraphs}</article><time itemprop="dateModified" datetime="2022-05-12">12 May 2022</time>` } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target: articleTarget }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.ok(requests.some(request => request.url === projectUrl), "The quotation comes from the fetched publisher, not the search response");
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.participants, []);
  assert.ok(normalized.dates.some(date => date.kind === "updated_at" && date.value === "2022-05-12"));
  assert.equal(normalized.metadata.publicFactsPermitted, false, "A date-only factual branch must not suppress the useful quotation");
  // Assertions validate the adapter-produced projection before its fields are used.
  const projection = normalized.metadata.publicProjection as { kind: string; text: string; sourceUrl: string; title: string; authors: string[];
    provenance: { sourceUrl: string; locator: string; quote: string }[] };
  assert.equal(projection.kind, "quotation");
  assert.equal(projection.text, opening);
  assert.equal(projection.sourceUrl, projectUrl);
  assert.equal(projection.title, title);
  assert.deepEqual(projection.authors, ["Source Author"]);
  assert.ok(projection.text.length <= 1_000 && projection.text.length <= normalized.text.length * 0.2);
  assert.deepEqual(projection.provenance, [{ sourceUrl: projectUrl, locator: `text:offset:0-${opening.length}`, quote: opening }]);
  for (const provenance of projection.provenance) {
    const offsets = provenance.locator.match(/^text:offset:(\d+)-(\d+)$/u);
    assert.ok(offsets);
    assert.equal(normalized.text.slice(Number(offsets[1]), Number(offsets[2])), provenance.quote);
  }
  const source = createSources().find(source => source.id === "public-web-search");
  assert.ok(source);
  const publication = prepareSourcePublication({ ...source, config: { ...source.config, publicDisplay: false, publicFacts: true, publicQuotations: true } }, normalized);
  assert.ok(publication);
  assert.equal(publication.text, opening);
  assert.equal(publication.textOnly, true);
  assert.equal(publication.pages[0]?.fragments[0]?.locator, "public-quotation:text");
  assert.match(publication.extractionVersion, /:public-quotation-1:[a-f\d]{16}$/u);
  assert.match(publication.basis, /Article 19\(1\)/u);
  assert.doesNotMatch(publication.text, /INDEX_ONLY_FORECAST|2029|2022-05-12/u);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  assert.equal(normalized.metadata.absenceEstablished, false);
});

test("quotation fallback requires an actual matched authored page, not source text or attribution invented from the index", async () => {
  const articleTarget: SourceTarget = { projectId: "article-cedar", projectName: "Cedar Meadow", city: "Astana" };
  for (const sample of [
    { title: "Cedar Meadow in Astana", opening: "Cedar Meadow is a residential project in Astana.", author: "", matched: true },
    { title: "Other development in London", opening: "An unrelated residential development in London includes flats and gardens.", author: "Source Author", matched: false },
  ]) {
    const paragraphs = "<p>Shared courtyards separate residential entrances from public pedestrian routes through landscaped spaces.</p>".repeat(14);
    const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
      pages: { [projectUrl]: { body: `<title>${sample.title}</title><meta name="author" content="${sample.author}"><article><p>${sample.opening}</p>${paragraphs}</article><time itemprop="dateModified" datetime="2022-05-12">12 May 2022</time>` } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await publicWebSearchAdapter.discover({ target: articleTarget }, context);
    const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.identity?.status === "matched", sample.matched);
    assert.deepEqual(normalized.metadata.authors, sample.author ? [sample.author] : []);
    const projection = normalized.metadata.publicProjection;
    assert.ok(projection && typeof projection === "object" && "kind" in projection);
    assert.equal(projection.kind, "facts");
    assert.equal(normalized.metadata.publicFactsPermitted, true);
  }
});

test("domain-scoped discovery reaches the alternate index when the primary ignores its site restriction", async () => {
  const nativePost = "https://t.me/cedar_meadow/42";
  const { http } = fixture({
    bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
    seznam: () => seznam([
      { url: nativePost, title: "Cedar Meadow in Astana", description: projectText },
      { url: "https://t.me.evil.example/cedar_meadow/42", title: "Cedar Meadow in Astana", description: projectText },
    ]),
  });
  const result = await publicWebSearchAdapter.discover({ query: 'site:t.me "Cedar Meadow" Astana', target, domain: "t.me" }, { http, settings: { maxQueries: 1 } });
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records.map(record => record.url), [nativePost]);
  assert.equal(result.records[0]!.document, undefined);
});

test("a private or path-bearing search domain is rejected before networking", async () => {
  const { http, requests } = fixture({});
  for (const domain of ["127.0.0.1", "localhost", "t.me/channel"]) {
    const result = await publicWebSearchAdapter.discover({ query: "Cedar Meadow", domain }, { http });
    assert.equal(result.access.status, "needs_configuration");
    assert.deepEqual(result.records, []);
  }
  assert.deepEqual(requests, []);
});
