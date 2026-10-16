import assert from "node:assert/strict";
import test from "node:test";
import { extractKhcEngineeringProgress, extractProgressMeasurements, progressFactsProjection } from "./progress-facts.js";
import type { ExtractedPage, TextFragment } from "./types.js";

const SOURCE = "https://khc.kz/upload/iblock/test/engineering.pdf";
function page(number: number, cells: readonly [text: string, x: number, y: number, width?: number][]): ExtractedPage {
  let offset = 0;
  const fragments: TextFragment[] = cells.map(([text, x, y, width = text.length * 5]) => {
    const start = offset; offset += text.length + 1;
    return { text, start, end: offset - 1, locator: `page:${number}:text:${start}-${offset - 1}`, bounds: [x, y, width, 10] };
  });
  return { number, width: 842, height: 595, text: fragments.map(fragment => fragment.text).join("\n"), fragments };
}
function engineeringPages(object = "ЖК V-Club"): ExtractedPage[] {
  return [page(2, [
    ["Отчет инжиниринговой компании в сфере долевого участия", 36, 10],
    ["Отчетный период мониторинга: с 01.02.2025 года по 28.02.2025 года", 36, 30],
    [`Информация по проекту: ${object}`, 36, 50],
    ['Круг лиц представляющих: ТОО "Независимый инженер", БИН 050140003046', 36, 70],
  ]), page(17, [
    ["8. О ходе выполнения строительно-монтажных работ", 36, 57], ["Таблица 3", 748, 107, 58],
    ["План,", 244, 131, 27], ["Факт,", 286, 131, 25], ["Отклонение (+/-)", 325, 131, 80],
    ["План с нарастающим", 416, 131, 103], ["Факт с нарастающим", 530, 131, 101], ["Отклонение по нарастающему (+/-)", 640, 131, 161], ["%", 576, 146, 9],
    ["11", 38, 396, 12], ["Всего (только СМР)", 98, 396, 92], ["0.00", 248, 396, 20], ["0.00", 292, 396, 20], ["0.00", 352, 396, 20], ["100.00", 452, 396, 31], ["99.79", 568, 396, 25], ["-0.21", 710, 396, 25],
    ["12", 38, 416, 12], ["Прочее", 98, 416, 45], ["100.00", 452, 416, 31], ["1.95", 568, 416, 25],
    ["13", 38, 435, 12], ["Всего (СМР + Прочее)", 92, 435, 105], ["0.00", 248, 435, 20], ["0.00", 292, 435, 20], ["0.00", 352, 435, 20], ["100.00", 452, 435, 31], ["99.27", 568, 435, 25], ["-0.73", 710, 435, 25],
  ])];
}

test("table identity, cumulative actual header and separate total rows select two different engineering metrics", () => {
  const pages = engineeringPages();
  const result = extractKhcEngineeringProgress(pages, SOURCE);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.measurements.map(measurement => [measurement.metricKind, measurement.readyPercent]), [["cumulative_smr", 99.79], ["cumulative_smr_and_other", 99.27]]);
  assert.deepEqual(result.reportingPeriod && [result.reportingPeriod.from, result.reportingPeriod.through], ["2025-02-01", "2025-02-28"]);
  for (const measurement of result.measurements) {
    assert.equal(measurement.measuredAt, "2025-02-28");
    assert.equal(measurement.extent, "unqualified");
    assert.equal(measurement.role, "independent_measurement");
    assert.equal(measurement.provenance.value[0]!.page, 17);
    assert.deepEqual(measurement.provenance.value[0]!.bounds, [568, measurement.readyPercent === 99.79 ? 396 : 435, 25, 10]);
    for (const proof of Object.values(measurement.provenance).flat()) {
      const original = pages.find(page => page.number === proof.page)!.fragments.find(fragment => fragment.locator === proof.locator);
      assert.equal(proof.quote, original!.text);
    }
  }
  assert.notEqual(result.measurements[0]!.measurementBasisId, result.measurements[1]!.measurementBasisId);
});

test("unreadable and ambiguous cells remain partial, never substituted with nearby plan or unrelated-row percentages", () => {
  for (const modify of [
    (pages: ExtractedPage[]) => { pages[1]!.fragments = pages[1]!.fragments.filter(fragment => fragment.text !== "99.79"); },
    (pages: ExtractedPage[]) => { pages[1]!.fragments.find(fragment => fragment.text === "Факт с нарастающим")!.text = "Фактический бюджет"; },
    (pages: ExtractedPage[]) => { pages[1]!.fragments.push(...page(17, [["14", 38, 470, 12], ["Всего (только СМР)", 98, 470, 92], ["38.00", 568, 470, 25]]).fragments); },
    (pages: ExtractedPage[]) => { pages[1]!.fragments = pages[1]!.fragments.map(({ bounds: _bounds, ...fragment }) => fragment); },
  ]) {
    const pages = engineeringPages(); modify(pages);
    const result = extractKhcEngineeringProgress(pages, SOURCE);
    assert.equal(result.status, "partial");
    assert.equal(result.measurements.some(measurement => measurement.metricKind === "cumulative_smr"), false);
    assert.equal(result.measurements.some(measurement => measurement.readyPercent === 100 || measurement.readyPercent === 1.95), false);
  }
});

test("the PDF itself must supply the monitoring period, object and independent engineering attribution", () => {
  for (const text of ["Отчетный период мониторинга:", "Информация по проекту:", "Круг лиц представляющих:", "Отчет инжиниринговой компании"]) {
    const pages = engineeringPages();
    pages[0]!.text = pages[0]!.text.split("\n").filter(line => !line.startsWith(text)).join("\n");
    assert.equal(extractKhcEngineeringProgress(pages, SOURCE).measurements.length, 0);
  }
  const block = extractKhcEngineeringProgress(engineeringPages("ЖК V-Club, блок А"), SOURCE);
  assert.equal(block.measurements[0]!.partLabel, "блок А");
  assert.equal(block.measurements[0]!.extent, "part_set");
  const several = extractKhcEngineeringProgress(engineeringPages("ЖК V-Club, блок А, блок Б"), SOURCE);
  assert.equal(several.measurements[0]!.partLabel, null);
  assert.equal(several.measurements[0]!.extent, "unqualified", "A multi-part source cannot be silently attributed to its first mentioned block");
});

test("one dated official inspection statement preserves separately attributed readings and explicit cross-date comparison", () => {
  const text = "ЖК «Проверочный», блок А. По состоянию на 01.03.2025 по заявлению застройщика строительная готовность блока А составляет 80%. Независимая проверка установила на дату 10.03.2025: фактическая строительная готовность блока А составляет 40%.";
  const result = extractProgressMeasurements({ sourceUrl: "https://www.gov.kz/inspection", text });
  assert.deepEqual(result.map(measurement => [measurement.role, measurement.readyPercent, measurement.measuredAt]), [["developer_statement", 80, "2025-03-01"], ["independent_measurement", 40, "2025-03-10"]]);
  assert.equal(result[0]!.comparison!.id, result[1]!.comparison!.id);
  assert.equal(result[0]!.provenance.value[0]!.quote, text);
  assert.equal(result[0]!.partLabel, "блок А");
  const projection = progressFactsProjection({ sourceUrl: "https://www.gov.kz/inspection", measurements: result });
  assert.equal(projection.rawPublicDisplay, false);
  const published = projection.publicProjection as { text: string; provenance: unknown[] };
  assert.equal(JSON.parse(published.text).progressMeasurements.length, 2);
  assert.equal(published.provenance.length, 1);
});

test("a month-only developer observation retains month precision without an invented cutoff day", () => {
  const result = extractProgressMeasurements({ sourceUrl: "https://developer.test/progress", role: "developer_statement", text: "ЖК «Проверочный» в целом: за февраль 2025 строительная готовность составляет 80%." });
  assert.equal(result.length, 1);
  assert.equal(result[0]!.measuredAt, "2025-02");
  assert.equal(result[0]!.datePrecision, "month");
  assert.equal(result[0]!.extent, "whole_project");
});

test("plans, foundation completion, budget, visual guesses, ambiguous object and part pairs and private contact contexts are not achieved comparable progress", () => {
  const base = "ЖК «Проверочный» в целом: на дату 01.03.2025 строительная готовность составляет 80%.";
  for (const text of [
    base.replace("составляет", "будет составлять"), base.replace("строительная готовность", "готовность фундамента"),
    base.replace("строительная готовность", "освоение бюджета и готовность"), base.replace("80%", "около 80%"),
    base + " По фото визуально подтверждено.", base.replace("80%", "не достигла 80%"),
    "ЖК «Первый» на дату 01.03.2025 по заявлению застройщика: строительная готовность 80%; проверка установила: фактическая готовность ЖК «Второй» на дату 01.03.2025 40%.",
    "ЖК «Проверочный», блок А: на дату 01.03.2025 по заявлению застройщика строительная готовность 80%; проверка установила: фактическая готовность блока Б на дату 01.03.2025 40%.",
    base + " Контакт: private@example.test.", base + " ИИН 900101123456.", base.replace("на дату 01.03.2025", "Опубликовано 01.03.2025"),
  ]) assert.deepEqual(extractProgressMeasurements({ sourceUrl: "https://example.test/notice", text }), [], text);
});

test("a separately published inspection states its own achieved measurement without borrowing a developer role", () => {
  const text = "ЖК «Проверочный», блок А. Независимая проверка на дату 10.03.2025 установила: строительная готовность блока А составляет 40%.";
  const measurements = extractProgressMeasurements({ sourceUrl: "https://www.gov.kz/inspection", text });
  assert.equal(measurements.length, 1);
  assert.equal(measurements[0]!.role, "independent_measurement");
  assert.equal(measurements[0]!.attributionLabel, "проверка на дату 10.03.2025 установила");
  assert.equal(measurements[0]!.provenance.attribution[0]!.quote, text);
  const developer = extractProgressMeasurements({ sourceUrl: "https://developer.example/progress", role: "developer_statement",
    text: "ЖК «Проверочный», блок А: на дату 10.03.2025 фактическая строительная готовность составляет 80%." });
  assert.equal(developer[0]!.role, "developer_statement", "Calling a value actual does not make a developer an independent inspector");
});
