import test from "node:test";
import assert from "node:assert/strict";
import { extractGuaranteeRows } from "./adapters/khc.js";
import type { ExtractedPage, TextFragment } from "./types.js";

function fragment(text: string, x: number, y: number, page = 1, width = 40): TextFragment {
  return { text, start: 0, end: text.length, bounds: [x, y, width, 7.92], locator: `page:${page}:text:0` };
}
function headers(page: number): TextFragment[] {
  return [fragment("НОМЕР ДОГОВОРА", 76, 36.74, page), fragment("ЗАСТРОЙЩИК", 201, 36.74, page), fragment("НАИМЕНОВАНИЕ ОБЪЕКТА", 363, 36.74, page), fragment("ПЛОЩАДЬ", 513, 36.74, page)];
}

test("KHC reconstructs source split ordinal digits instead of generating duplicate one-digit rows", () => {
  const fragments = [...headers(1), fragment("МЖК PARASAT II, 3 ОЧЕРЕДЬ, 6", 350.98, 67.7), fragment("ПЯТЕН", 350.98, 76.82),
    fragment("1", 41.064, 113.57, 1, 3.61152), fragment("0", 44.664, 113.57, 1, 3.61152),
    fragment("Дополнительное соглашение №5 к", 58.824, 95.33), fragment("ДПГ-23-02-064/147 от 20.07.2023 г.", 58.824, 104.45),
    fragment("23.05.2025", 127, 113.57), fragment("ТОО PARASAT CAPITAL", 184, 113.57), fragment("ТОО PARASAT II", 276, 113.57), fragment("21.07.2026", 610, 113.57),
    fragment("МЖК КАСПИЙ, ПЯТНО 10-12", 350.98, 175), fragment("г. Алматы, Алатауский район", 350.98, 185),
    fragment("1", 41.064, 205, 1, 3.61152), fragment("1", 44.664, 205, 1, 3.61152), fragment("ДПГ-25-02-074/186", 58.824, 205),
    fragment("25.04.2025", 127, 205), fragment("ТОО SMR-EURASIA", 184, 205), fragment("ТОО CASPIY BUILDS", 276, 205), fragment("12.08.2026", 610, 205)];
  const page: ExtractedPage = { number: 1, width: 792, height: 612, text: "По состоянию на 02.10.2026 Всего договоров: 56", fragments };
  const result = extractGuaranteeRows([page], "https://khc.kz/register.pdf");
  assert.deepEqual(result.rows.map((row) => row.rowNumber), [10, 11]);
  assert.equal(result.rows[0]!.contractNumber, "ДПГ-23-02-064/147");
  assert.equal(result.rows[1]!.contractNumber, "ДПГ-25-02-074/186");
  assert.equal(result.rows.every((row) => row.status === "extracted"), true);
  assert.equal(result.rows.some((row) => row.warnings.some((warning) => warning.includes("повторяется"))), false);
  assert.equal(result.advertisedCount, 56);
  assert.ok(result.missingRowNumbers.includes(6));
  assert.ok(result.missingRowNumbers.includes(8));
  assert.equal(result.missingRowNumbers.includes(10), false);
  assert.ok(result.warnings.some((warning) => warning.includes("извлечено 2 строк. Полнота не подтверждена")));
  assert.equal(result.rows[1]!.fieldProvenance.contractNumber![0]!.locator, "pdf:page:1:row:11:column:1");
});

test("KHC carries a continued project cell across a repeated page header without merging the next row", () => {
  const first: ExtractedPage = { number: 1, width: 792, height: 612, text: "По состоянию на 02.10.2026 Всего договоров: 56", fragments: [...headers(1),
    fragment("МЖК КАСПИЙ, ПЯТНО 10-12", 350.98, 500), fragment("Кадастровый номер 20-321-032-", 350.98, 565),
    fragment("1", 41.064, 535), fragment("1", 44.664, 535), fragment("ДПГ-25-02-074/186", 58.824, 535), fragment("25.04.2025", 127, 535),
    fragment("ТОО SMR-EURASIA", 184, 535), fragment("ТОО CASPIY BUILDS", 276, 535), fragment("12.08.2026", 610, 535)] };
  const second: ExtractedPage = { number: 2, width: 792, height: 612, text: "", fragments: [...headers(2), fragment("342, пятно 11", 350.98, 67.7, 2),
    fragment("МЖК АТМОСФЕРА, IV ОЧЕРЕДЬ", 350.98, 185.35, 2), fragment("1", 41.064, 263.38, 2), fragment("2", 44.664, 263.38, 2),
    fragment("ДПГ-25-02-052/185", 58.824, 263.38, 2), fragment("30.04.2025", 127, 263.38, 2), fragment("ТОО ATAMURA GROUP", 184, 263.38, 2),
    fragment("ТОО TITAN DEVELOPMENT", 276, 263.38, 2), fragment("11.12.2026", 610, 263.38, 2)] };
  const result = extractGuaranteeRows([first, second], "https://khc.kz/register.pdf");
  assert.deepEqual(result.rows.map((row) => row.rowNumber), [11, 12]);
  assert.match(result.rows[0]!.projectDescription, /Кадастровый номер 20-321-032-\n342, пятно 11/);
  assert.doesNotMatch(result.rows[0]!.projectDescription, /АТМОСФЕРА/);
  assert.equal(result.rows[0]!.fieldProvenance.projectDescription!.length, 2);
  assert.equal(result.rows[0]!.fieldProvenance.projectDescription![1]!.page, 2);
  assert.equal(result.rows[1]!.signedAt, "2025-04-30");
});
