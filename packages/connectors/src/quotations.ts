import { projectSearchName } from "./entity-match.js";
import type { SourceTarget } from "./types.js";

/** Exact target-relevant source quotations use the existing attributed news policy, never index snippets. */
export function publicAttributedQuotation(input: { text: string; target: SourceTarget; sourceUrl: string; title: string; authors: string[] }): Record<string, unknown> | undefined {
  const { text: value, target, sourceUrl, title, authors } = input;
  if (!authors.length) return undefined;
  const budget = Math.min(1_000, Math.floor(value.length * 0.2));
  const segments = [...new Intl.Segmenter("ru", { granularity: "sentence" }).segment(value)];
  const identitySignals = [target.projectName, ...(target.projectName ? [projectSearchName(target.projectName)] : []), ...(target.projectAliases ?? []), ...(target.developerNames ?? []), ...(target.bins ?? []),
    ...(target.companies ?? []).flatMap((company) => [...company.names, ...company.bins])]
    .filter((signal): signal is string => Boolean(signal)).map((signal) => signal.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()).filter(Boolean);
  const quotations: { text: string; start: number; end: number }[] = [];
  let used = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const quote = segment.segment.trim();
    if (!quote || quote.length > budget || /(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+7|8)[\s(]*\d{3}[)\s-]*\d{3}|\b(?:ИИН|IIN)\s*:?\s*\d{12})/iu.test(quote)) continue;
    const comparable = ` ${quote.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    if (!identitySignals.some((signal) => comparable.includes(` ${signal} `))) continue;
    const start = segment.index + segment.segment.indexOf(quote);
    // A preceding short sentence supplies attribution/location when the hit is a list of ЖК names.
    const previous = segments[index - 1];
    const previousQuote = previous?.segment.trim();
    if (previous && previousQuote && !quotations.some((entry) => entry.start === previous.index + previous.segment.indexOf(previousQuote)) &&
      !/(?:https?:\/\/|@|(?:\+7|8)[\s(]*\d{3}[)\s-]*\d{3}|ИИН)/iu.test(previousQuote) && used + previousQuote.length + quote.length + (quotations.length ? 4 : 2) <= budget) {
      const previousStart = previous.index + previous.segment.indexOf(previousQuote);
      quotations.push({ text: previousQuote, start: previousStart, end: previousStart + previousQuote.length }); used += previousQuote.length + (quotations.length > 1 ? 2 : 0);
    }
    if (!quotations.some((entry) => entry.start === start) && used + quote.length + (quotations.length ? 2 : 0) <= budget) {
      quotations.push({ text: quote, start, end: start + quote.length }); used += quote.length + (quotations.length > 1 ? 2 : 0);
    }
  }
  if (!quotations.length) return undefined;
  return { text: quotations.map((entry) => entry.text).join("\n\n"), kind: "quotation",
    basis: "Informational quotation with author/source attribution, Kazakhstan Copyright Law Article 19(1): https://adilet.zan.kz/rus/docs/Z960000006_",
    sourceUrl, title, authors,
    provenance: quotations.map((entry) => ({ sourceUrl, locator: `text:offset:${entry.start}-${entry.end}`, quote: entry.text })) };
}
