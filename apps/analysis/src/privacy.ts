import type { EvidenceCitation, EvidenceFragment } from "../../../packages/analysis-contracts/src/index.js";

export function redactSensitiveText(text: string, companyBins: readonly string[]): string {
  return text.replace(/(?<!\d)\d{12}(?!\d)/g, (value) => companyBins.includes(value) ? value : "█".repeat(value.length))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, (value) => "█".repeat(value.length))
    .replace(/(?:\+7|8)[ ()-]*\d{3}[ ()-]*\d{3}[ ()-]*\d{2}[ ()-]*\d{2}(?!\d)/g, (value) => "█".repeat(value.length));
}

/** Redaction changes a span, not the validity or offsets of the surrounding public text. */
export function publicEvidenceLines(fragment: EvidenceFragment, text: string, companyBins: readonly string[]) {
  const lines: ({ citation: EvidenceCitation } | { redactedText: string; citation: null })[] = [];
  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    let start = match.index;
    let unchanged = fragment.text[start] === text[start];
    const end = start + match[0].length;
    for (let index = start + 1; index <= end; index++) {
      const same = index < end && fragment.text[index] === text[index];
      if (index < end && same === unchanged) continue;
      const quote = text.slice(start, index);
      if (unchanged && quote.trim() && redactSensitiveText(quote, companyBins) === quote)
        lines.push({ citation: { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start, end: index } });
      else lines.push({ redactedText: redactSensitiveText(quote, companyBins), citation: null });
      start = index;
      unchanged = same;
    }
  }
  return lines;
}
