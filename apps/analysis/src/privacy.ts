import type { EvidenceCitation, EvidenceFragment } from "../../../packages/analysis-contracts/src/index.js";
import { redactSensitiveText } from "../../../packages/analysis-contracts/src/validation.js";

/** Redaction changes a span, not the validity or offsets of the surrounding public text. */
export function publicEvidenceLines(fragment: EvidenceFragment, text: string, companyBins: readonly string[], maxQuoteCharacters = Number.POSITIVE_INFINITY, startOffset = 0) {
  const lines: ({ citation: EvidenceCitation } | { redactedText: string; citation: null })[] = [];
  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    let start = match.index;
    let unchanged = fragment.text[startOffset + start] === text[start];
    const end = start + match[0].length;
    for (let index = start + 1; index <= end; index++) {
      const same = index < end && fragment.text[startOffset + index] === text[index];
      if (index < end && same === unchanged) continue;
      const quote = text.slice(start, index);
      if (unchanged && quote.trim() && redactSensitiveText(quote, companyBins) === quote) {
        let from = start;
        while (from < index) {
          let to = Math.min(index, from + maxQuoteCharacters);
          if (to < index) {
            const boundary = [...text.slice(from, to).matchAll(/[.!?](?=\s)|\s/gu)].at(-1);
            if (boundary && boundary.index > 0) to = from + boundary.index + (boundary[0].trim() ? 1 : 0);
          }
          const passage = text.slice(from, to);
          const trimmed = Number.isFinite(maxQuoteCharacters) ? passage.trim() : passage;
          if (trimmed) {
            const offset = from + passage.indexOf(trimmed);
            lines.push({ citation: { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: trimmed, start: startOffset + offset, end: startOffset + offset + trimmed.length } });
          }
          from = to;
        }
      } else lines.push({ redactedText: redactSensitiveText(quote, companyBins), citation: null });
      start = index;
      unchanged = same;
    }
  }
  return lines;
}
