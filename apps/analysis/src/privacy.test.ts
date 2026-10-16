import assert from "node:assert/strict";
import test from "node:test";
import { redactSensitiveText, validateEvidenceCitation } from "../../../packages/analysis-contracts/src/validation.js";
import type { EvidenceFragment } from "../../../packages/analysis-contracts/src/types.js";
import { publicEvidenceLines } from "./privacy.js";

function fragment(text: string): EvidenceFragment {
  return { id: "public-evidence", materialId: "material", sourceVersionId: "source-version", text, page: 1, locator: "json", extractionVersion: "native-json-1" };
}

test("a partly redacted single-line native JSON keeps exact public facts citable without exposing hidden values", () => {
  const source = fragment(JSON.stringify({ cadastralNumber: "050850911463", address: "Есенберлина, 56", area: 5045,
    bin: "220740026935", phone: "+7 777 123 45 67", contact: "private@example.test", purpose: "Строительство жилого комплекса" }));
  const bins = ["220740026935"];
  const lines = publicEvidenceLines(source, redactSensitiveText(source.text, bins), bins);
  const packet = JSON.parse(redactSensitiveText(JSON.stringify(lines), bins)) as typeof lines;
  const citations = packet.flatMap(line => line.citation ? [line.citation] : []);
  assert.ok(citations.some(citation => citation.quote.includes('"area":5045') && citation.quote.includes("Есенберлина, 56")));
  assert.ok(citations.some(citation => citation.quote.includes('"bin":"220740026935"')));
  assert.ok(citations.some(citation => citation.quote.includes("Строительство жилого комплекса")));
  for (const citation of citations) assert.equal(validateEvidenceCitation(citation, [source]), null);
  const serialized = JSON.stringify(packet);
  assert.equal(serialized.includes("private@example.test"), false);
  assert.equal(serialized.includes("777 123 45 67"), false);
});

test("public citations preserve original UTF-16 offsets across CRLF, redaction and a truncated prefix", () => {
  const source = fragment("🏠 Начало\r\nИИН 990101123456; площадь участка 5045 м²\nСледующая страница не включена");
  const end = source.text.indexOf("\nСледующая");
  const text = redactSensitiveText(source.text.slice(0, end), []);
  const citations = publicEvidenceLines(source, text, []).flatMap(line => line.citation ? [line.citation] : []);
  assert.ok(citations.some(citation => citation.start === 0 && citation.quote === "🏠 Начало"));
  const area = citations.find(citation => citation.quote.includes("площадь участка 5045 м²"));
  assert.ok(area);
  assert.equal(area.end, end);
  for (const citation of citations) {
    assert.equal(validateEvidenceCitation(citation, [source]), null);
    assert.ok(citation.end <= end);
    assert.equal(citation.quote.includes("990101123456"), false);
  }
});

test("a wholly redacted fragment provides no fabricated original quotation", () => {
  const source = fragment("990101123456");
  const lines = publicEvidenceLines(source, redactSensitiveText(source.text, []), []);
  assert.equal(lines.some(line => line.citation !== null), false);
  assert.equal(JSON.stringify(lines).includes(source.text), false);
});

test("public page continuation beyond the initial excerpt keeps exact UTF-16 offsets and redaction", () => {
  const source = fragment("Начальная часть длинного документа. ".repeat(500) + "ИИН 990101123456; назначение участка — жилой комплекс.\r\nПлощадь 5045 м².");
  const start = source.text.indexOf("ИИН");
  assert.ok(start > 12_000);
  const text = redactSensitiveText(source.text, []).slice(start);
  const lines = publicEvidenceLines(source, text, [], Number.POSITIVE_INFINITY, start);
  const citations = lines.flatMap(line => line.citation ? [line.citation] : []);
  assert.ok(citations.some(citation => citation.quote.includes("назначение участка — жилой комплекс")));
  assert.ok(citations.some(citation => citation.quote === "Площадь 5045 м²."));
  for (const citation of citations) {
    assert.ok(citation.start >= start);
    assert.equal(validateEvidenceCitation(citation, [source]), null);
  }
  assert.equal(JSON.stringify(lines).includes("990101123456"), false);
});
