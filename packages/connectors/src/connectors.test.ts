import test from "node:test";
import assert from "node:assert/strict";
import { validatePublicUrl, isPublicAddress, parseRetryAfter } from "./http.js";
import { importDocument } from "./adapters/page.js";
import { extractDocument, extractHtml } from "./extraction.js";
import { extractStructuredFacts, parseSourceDate, type BuildingFact } from "./facts.js";
import { contentHashes } from "./hash.js";
import { extractGuaranteeRows } from "./adapters/khc.js";
import { validateGeometry } from "./adapters/wfs.js";
import { HomeportalAdapter } from "./adapters/homeportal.js";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import { telegramPreviewAdapter } from "./adapters/telegram.js";
import type { ConnectorContext, ExtractedPage, HttpClient, SourceDate, TextFragment } from "./types.js";

const bytes = new TextEncoder();

test("public URL policy rejects local, encoded, translated and non-HTTP targets", () => {
  for (const url of ["http://127.0.0.1", "http://2130706433", "http://0x7f000001", "http://[::1]", "http://[::ffff:127.0.0.1]", "http://169.254.169.254/latest/meta-data/", "https://10.0.0.1", "https://192.168.1.1", "https://service.internal", "https://localhost.", "https://user:secret@example.com", "https://example.com:3000", "file:///etc/passwd"]) {
    assert.throws(() => validatePublicUrl(url), url);
  }
  assert.equal(validatePublicUrl("https://example.com/path", ["example.com"]).hostname, "example.com");
  assert.throws(() => validatePublicUrl("https://example.com.attacker.com", ["example.com"]));
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  assert.equal(isPublicAddress("2001:db8::1"), false);
  assert.equal(isPublicAddress("100.64.0.1"), false);
  assert.equal(isPublicAddress("198.18.0.1"), false);
});

test("Retry-After preserves seconds and absolute date without inventing a retry", () => {
  assert.equal(parseRetryAfter("120"), 120);
  assert.equal(parseRetryAfter("Thu, 15 Oct 2026 10:02:00 GMT", Date.parse("2026-10-15T10:00:00Z")), 120);
  assert.equal(parseRetryAfter("invalid"), undefined);
});

test("HTML includes div, span and loose text when headings already exist", () => {
  const extraction = extractHtml("<main><h1>Договор</h1><div>Возврат в течение <span>90 дней</span></div>Құрылыс мерзімі</main>", "https://example.com/");
  assert.match(extraction.text, /90 дней/);
  assert.match(extraction.text, /Құрылыс мерзімі/);
  assert.equal(extraction.status, "ready");
  assert.equal(extraction.pages[0]!.fragments.filter((fragment) => fragment.text.includes("90 дней")).length, 1);
});

test("document link labels exclude embedded CSS and hidden text without moving original anchor references", () => {
  const html = `<nav><a href="/navigation">Навигация</a></nav><main><a href="/brochure.pdf">СКАЧАТЬ БУКЛЕТ<style>.button { color: white; }</style><span hidden>Служебный текст</span><span aria-hidden="true">Иконка</span></a><a href="/permit.pdf" title="Разрешение"><svg><title>Декоративная иконка</title></svg></a></main>`;
  const extraction = extractHtml(html, "https://example.com/");
  assert.deepEqual(extraction.links, [
    { url: "https://example.com/navigation", text: "Навигация", locator: "html:a:0" },
    { url: "https://example.com/brochure.pdf", text: "СКАЧАТЬ БУКЛЕТ", locator: "html:a:1" },
    { url: "https://example.com/permit.pdf", text: "Разрешение", locator: "html:a:2" },
  ]);
});

test("incidental HTML, counters and key ordering deduplicate, changed payment clause does not", async () => {
  const base = "<title>Договор</title><main><h1>Условия</h1><div>Возврат через 90 дней</div></main>";
  const first = await importDocument({ bytes: bytes.encode(`<nav>1</nav>${base}<script>counter=1</script>`), mediaType: "text/html", sourceUrl: "https://example.com/contract" });
  const repeated = await importDocument({ bytes: bytes.encode(`<nav>2</nav>${base}<script>counter=2</script>`), mediaType: "text/html", sourceUrl: "https://example.com/contract" });
  const changed = await importDocument({ bytes: bytes.encode(base.replace("90 дней", "180 дней")), mediaType: "text/html", sourceUrl: "https://example.com/contract" });
  assert.notEqual(first.normalized.rawHash, repeated.normalized.rawHash);
  assert.equal(first.normalized.significantHash, repeated.normalized.significantHash);
  assert.notEqual(first.normalized.significantHash, changed.normalized.significantHash);
  assert.equal(contentHashes(bytes.encode("a"), { a: 1, b: 2 }).significantHash, contentHashes(bytes.encode("b"), { b: 2, a: 1 }).significantHash);
});

test("Russian and Kazakh dates keep date precision and BIN remains a string", () => {
  assert.deepEqual(parseSourceDate("02.10.2026"), { value: "2026-10-02", precision: "day", timeZone: null });
  assert.equal(parseSourceDate("15 қазан 2026")?.value, "2026-10-15");
  assert.equal(parseSourceDate("2026 жылғы 15 қазан")?.value, "2026-10-15");
  assert.equal(parseSourceDate("31.02.2026"), null);
  const facts = extractStructuredFacts({ text: 'Застройщик: ТОО «Компания А», БИН 001040000001\nВыдано 02.10.2026', sourceUrl: "https://example.com/act" });
  assert.equal(facts.participants[0]!.bin, "001040000001");
  assert.equal(facts.participants[0]!.role, "developer");
  assert.equal(facts.dates[0]!.precision, "day");
  assert.match(facts.participants[0]!.provenance.quote!, /001040000001/);
});

test("Telegram keeps shared building projection and abbreviated completion quarters local to the matched project", async () => {
  for (const [quarter, value] of [["4 квартал 2027", "2027-Q4"], ["4 кв. 2026 года", "2026-Q4"], ["III кв.2026", "2026-Q3"]]) {
    // Same target, numeric facts and unrelated-project boundary as the Telegram projection regressions.
    const message = `ЖК Сынақ в Астане.<br>Цена от 420 000 тг/м²; первоначальный взнос 20%; 12 этажей, 240 квартир, площадь 56,5 м².<br>Сдача ${quarter}.<br>ЖК Өзге в Алматы. 30 этажей; 999 квартир; сдача 4 кв.2030.`;
    const fetchedAt = "2026-10-15T09:00:00Z";
    let requests = 0;
    const http: HttpClient = { async request(url) {
      requests += 1;
      return { access: { status: "available", message: "OK", checkedAt: fetchedAt }, document: {
        url, requestedUrl: url, contentType: "text/html", fetchedAt, status: 200, headers: {},
        body: bytes.encode(`<section class="tgme_channel_history"><div class="tgme_widget_message" data-post="testchannel/12"><div class="tgme_widget_message_text">${message}</div></div></section>`),
      } };
    } };
    const context: ConnectorContext = { http, settings: { channels: ["testchannel"] }, permissions: { automatedCollection: true } };
    const result = await telegramPreviewAdapter.discover({ target: { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" }, url: "https://t.me/testchannel/12" }, context);
    assert.equal(result.access.status, "available");
    assert.equal(result.records.length, 1);
    const normalized = await telegramPreviewAdapter.normalize(await telegramPreviewAdapter.fetch(result.records[0]!, context), context);
    assert.equal(normalized.identity?.status, "matched");
    assert.equal(normalized.metadata.publicFactsPermitted, true);
    const projection = normalized.metadata.publicProjection as { text: string };
    const facts = JSON.parse(projection.text) as { building: BuildingFact[]; dates: SourceDate[] };
    assert.deepEqual(facts.building.map(fact => [fact.kind, fact.value, fact.unit]), [["floors", 12, "floor"], ["apartments", 240, "apartment"], ["area", 56.5, "m2"]]);
    assert.deepEqual(facts.dates.filter(date => date.kind === "planned_completion").map(date => [date.value, date.precision]), [[value, "quarter"]]);
    for (const [index, quote] of ["12 этажей", "240 квартир", "площадь 56,5 м²"].entries()) {
      const start = normalized.text.indexOf(quote);
      assert.deepEqual(facts.building[index]!.provenance, { sourceUrl: normalized.url, locator: `text:offset:${start}-${start + quote.length}`, quote });
    }
    assert.equal(requests, 1);
  }
});

test("WFS MultiPolygon keeps shape, damaged rings are not replaced", () => {
  const geometry = { type: "MultiPolygon", coordinates: [[[[82.6, 49.9], [82.7, 49.9], [82.7, 50], [82.6, 49.9]]]] };
  assert.equal(validateGeometry(geometry).valid, true);
  const invalid = { type: "Polygon", coordinates: [[[82.6, 49.9], [82.7, 49.9], [82.7, 50]]] };
  const before = JSON.stringify(invalid);
  assert.equal(validateGeometry(invalid).valid, false);
  assert.equal(JSON.stringify(invalid), before);
});

test("KHC extracts dated scoped rows and reports count mismatch instead of fabricating rows", () => {
  const part = (text: string, x: number, y: number, width = 40): TextFragment => ({ text, start: 0, end: text.length, bounds: [x, y, width, 7], locator: "page:1:text:0" });
  const fragments = [part("НОМЕР ДОГОВОРА", 76, 90), part("ЗАСТРОЙЩИК", 201, 90), part("НАИМЕНОВАНИЕ", 363, 90), part("ПЛОЩАДЬ", 513, 90),
    part("1", 43, 150, 4), part("ДПГ-26-16-001/222", 59, 145, 60), part("02.10.2026", 127, 150), part("ТОО ҚҰРЫЛЫС", 184, 150),
    part("ТОО TEST", 276, 150), part("МЖК Сынақ, блок 1", 351, 120, 110), part("Строительство, первая очередь", 351, 130, 110), part("01.10.2027", 610, 150),
    part("ЖК", 438, 110, 10), part("ЖК", 437, 135, 10)];
  const page: ExtractedPage = { number: 1, width: 792, height: 612, text: "По состоянию на 02.10.2026 Всего договоров: 2", fragments };
  const result = extractGuaranteeRows([page], "https://khc.kz/test.pdf");
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]!.contractNumber, "ДПГ-26-16-001/222");
  assert.equal(result.rows[0]!.signedAt, "2026-10-02");
  assert.equal(result.rows[0]!.completionDate, "2027-10-01");
  assert.match(result.rows[0]!.scope!, /блок 1/);
  assert.equal(result.asOf!.value, "2026-10-02");
  assert.equal(result.rows[0]!.projectName, "МЖК Сынақ, блок 1");
  assert.equal(result.warnings.some((warning) => warning.includes("не извлечен номер")), false);
  assert.ok(result.warnings.some((warning) => warning.includes("Полнота не подтверждена")));
});

test("KHC reads split count digits on the heading line, not a later line", () => {
  const fragments: TextFragment[] = [
    { text: "Всего договоров:", start: 0, end: 16, bounds: [470, 48.5, 65, 9.12] },
    { text: "5", start: 17, end: 18, bounds: [536.78, 48.5, 4.15872, 9.12] },
    { text: "6", start: 19, end: 20, bounds: [540.86, 48.5, 4.15872, 9.12] },
    { text: "999", start: 21, end: 24, bounds: [540.86, 64, 12, 9.12] },
  ];
  const result = extractGuaranteeRows([{ number: 1, width: 792, height: 612, text: "Всего договоров: 5 6\n999", fragments }], "https://khc.kz/test.pdf");
  assert.equal(result.advertisedCount, 56);
});

test("source access failure is not a successful empty registry", async () => {
  const http: HttpClient = { async request() { return { access: { status: "forbidden", message: "HTTP 403", checkedAt: "2026-10-15T00:00:00Z", httpStatus: 403 } }; } };
  const adapter = new HomeportalAdapter("homeportal-search");
  const failed = await adapter.discover({ externalIds: { cityId: 73 } }, { http });
  assert.equal(failed.access.status, "forbidden");
  const emptyHttp: HttpClient = { async request(url) { return { access: { status: "available", message: "OK", checkedAt: "2026-10-15T00:00:00Z" }, document: {
    body: bytes.encode('{"suceess":true,"data":{"objects":{"data":[]}}}'), url, requestedUrl: url, contentType: "application/json", fetchedAt: "2026-10-15T00:00:00Z", status: 200, headers: {},
  } }; } };
  const empty = await adapter.discover({ externalIds: { cityId: 73 } }, { http: emptyHttp });
  assert.equal(empty.access.status, "available");
  assert.equal(empty.records.length, 0);
  assert.equal((await telegramPreviewAdapter.discover()).access.status, "permission_required");
  assert.equal((await createAdvertisingAdapter("meta-ads").discover()).access.status, "permission_required");
});

test("PDF text extraction preserves Russian and Kazakh characters page by page", async () => {
  const phrase = "Договор Құрылыс";
  const glyphs = [...new Set([...phrase])];
  const mapping = glyphs.map((char, index) => `<${(index + 1).toString(16).padStart(4, "0")}> <${char.charCodeAt(0).toString(16).padStart(4, "0")}>`).join("\n");
  const encoded = [...phrase].map((char) => (glyphs.indexOf(char) + 1).toString(16).padStart(4, "0")).join("");
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Test def /CMapType 2 def 1 begincodespacerange <0000> <ffff> endcodespacerange ${glyphs.length} beginbfchar ${mapping} endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
  const content = `BT /F1 12 Tf 20 100 Td <${encoded}> Tj ET`;
  const stream = (text: string) => `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 9 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 8 0 R >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 7 0 R >>",
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Test /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 6 0 R /DW 500 >>",
    "<< /Type /FontDescriptor /FontName /Test /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>",
    stream(cmap), stream(content), "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 8 0 R >>"];
  let pdf = "%PDF-1.7\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const extracted = await extractDocument({ bytes: bytes.encode(pdf), mediaType: "application/pdf" });
  assert.equal(extracted.pages.length, 2);
  assert.match(extracted.pages[0]!.text, /Құрылыс/);
  assert.match(extracted.pages[1]!.text, /Договор/);
  assert.ok(extracted.pages[0]!.fragments[0]!.bounds);
});
