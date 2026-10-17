import { projectSearchName } from "./entity-match.js";
import type { Provenance, SourceTarget } from "./types.js";

/** Exact target-relevant quotations; callers retain their separate author or publisher admission policy. */
export function publicAttributedQuotation(input: { text: string; target: SourceTarget; sourceUrl: string; title: string; authors: string[]; publisher?: string; evidence?: Provenance[] }): Record<string, unknown> | undefined {
  const { text: value, target, sourceUrl, title, authors } = input;
  if (!authors.length && !input.publisher?.trim()) return undefined;
  const budget = Math.min(1_000, Math.floor(value.length * 0.2));
  let segments: { segment: string; index: number }[] = [...new Intl.Segmenter("ru", { granularity: "sentence" }).segment(value)];
  if (input.evidence) {
    const ranges = input.evidence.flatMap(entry => {
      if (entry.sourceUrl !== sourceUrl || !entry.quote) return [];
      const locator = /^text:offset:(\d+)-(\d+)$/.exec(entry.locator);
      const start = locator ? Number(locator[1]) : value.indexOf(entry.quote);
      let end = locator ? Number(locator[2]) : start + entry.quote.length;
      if (start < 0 || end <= start || value.slice(start, end) !== entry.quote) return [];
      while (end < value.length && ".!?。！？".includes(value[end]!)) end += 1;
      return [{ start, end }];
    }).sort((left, right) => left.start - right.start || left.end - right.end);
    const scopes: { start: number; end: number }[] = [];
    for (const range of ranges) {
      const previous = scopes.at(-1);
      if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
      else scopes.push(range);
    }
    segments = segments.flatMap(segment => scopes.flatMap(scope => {
      const start = Math.max(segment.index, scope.start);
      const end = Math.min(segment.index + segment.segment.length, scope.end);
      return end > start ? [{ segment: value.slice(start, end), index: start }] : [];
    }));
  }
  const identitySignals = [target.projectName, ...(target.projectName ? [projectSearchName(target.projectName)] : []), ...(target.projectAliases ?? []), ...(target.developerNames ?? []), ...(target.bins ?? []),
    ...(target.companies ?? []).flatMap((company) => [...company.names, ...company.bins])]
    .filter((signal): signal is string => Boolean(signal)).map((signal) => signal.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()).filter(Boolean);
  const quotations: { text: string; start: number; end: number }[] = [];
  let used = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const quote = segment.segment.trim();
    if (!quote || quote.length > budget ||
      /(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+7|8)[\s(]*\d{3}[)\s-]*\d{3}|\b(?:ИИН|IIN)\s*:?\s*\d{12})/iu.test(quote)) continue;
    const comparable = ` ${quote.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    if (!identitySignals.some((signal) => comparable.includes(` ${signal} `))) continue;
    const start = segment.index + segment.segment.indexOf(quote);
    // A preceding short sentence supplies attribution/location when the hit is a list of ЖК names.
    const previous = segments[index - 1];
    const previousQuote = previous?.segment.trim();
    if (previous && previousQuote &&
      !quotations.some((entry) => entry.start === previous.index + previous.segment.indexOf(previousQuote)) &&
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
    sourceUrl, title, authors, ...(input.publisher?.trim() ? { publisher: input.publisher.trim() } : {}),
    provenance: quotations.map((entry) => ({ sourceUrl, locator: `text:offset:${entry.start}-${entry.end}`, quote: entry.text })) };
}
