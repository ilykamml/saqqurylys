import { load, type CheerioAPI } from "cheerio";
import { jsonrepair } from "jsonrepair";
import { parseSourceDate } from "./facts.js";
import { canonicalUrl, normalizeText } from "./hash.js";
import type { SourceDate } from "./types.js";

const MONTH_NAMES: Record<string, string> = {
  янв: "января", фев: "февраля", мар: "марта", апр: "апреля", июн: "июня", июл: "июля",
  авг: "августа", сен: "сентября", сент: "сентября", окт: "октября", ноя: "ноября", дек: "декабря",
  jan: "января", january: "января", feb: "февраля", february: "февраля", mar: "марта", march: "марта",
  apr: "апреля", april: "апреля", may: "мая", jun: "июня", june: "июня", jul: "июля", july: "июля",
  aug: "августа", august: "августа", sep: "сентября", sept: "сентября", september: "сентября",
  oct: "октября", october: "октября", nov: "ноября", november: "ноября", dec: "декабря", december: "декабря",
};
const EXCLUDED = "nav, footer, aside, [role='navigation'], [hidden], [aria-hidden='true'], .related, .related-news, .recommendations, .comments, .comments_box, [itemprop='comment'], [itemtype$='/Comment'], [itemprop='itemListElement']";
const DATE_LABEL = /^(?:(?:дата\s+)?(?:публикации|опубликовано|опубликован|обновлено|обновлен[оа]?|published(?:\s+(?:on|at))?|updated(?:\s+(?:on|at))?|жарияланған(?:\s+күні)?)\s*[:—–-]?\s*)/iu;
const WEEKDAY = /^(?:понедельник|вторник|среда|четверг|пятница|суббота|воскресенье|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s*,?\s+/iu;

/** A clock without an explicit offset is not a UTC instant. Its literal clock stays in provenance. */
function publicationDate(raw: string): Pick<SourceDate, "value" | "precision" | "timeZone"> | null {
  let value = normalizeText(raw).replace(/\s+/gu, " ").replace(DATE_LABEL, "").replace(WEEKDAY, "").trim();
  value = value.replace(/(?<!\p{L})([a-zа-яё]+)\.?(?!\p{L})/giu, (word, month: string) => MONTH_NAMES[month.toLowerCase()] ?? word);
  const direct = parseSourceDate(value);
  if (direct) return direct;
  const clock = /^(.*?)[T,\s]+([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(\.\d{1,3})?)?\s*(Z|[+-](?:0\d|1[0-3]):?[0-5]\d|[+-]14:?00)?$/iu.exec(value);
  if (!clock) return null;
  const day = parseSourceDate(clock[1]!.trim());
  if (day?.precision !== "day") return null;
  if (!clock[6]) return day;
  const zone = clock[6].replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  return parseSourceDate(`${day.value}T${clock[2]!.padStart(2, "0")}:${clock[3]}:${clock[4] ?? "00"}${clock[5] ?? ""}${zone}`);
}

/** Metadata, primary JSON-LD, time elements, then compact visible article datelines. Never article-event dates. */
export function extractHtmlSourceDates(html: string | CheerioAPI, sourceUrl: string): SourceDate[] {
  const $ = typeof html === "string" ? load(html) : html;
  const ranked: { rank: number; date: SourceDate }[] = [];
  const add = (raw: string | undefined, kind: string, locator: string, rank: number) => {
    if (!raw?.trim()) return;
    const parsed = publicationDate(raw);
    if (parsed) ranked.push({ rank, date: { ...parsed, kind, provenance: { sourceUrl, locator: `html:source-date:${locator}`, quote: raw } } });
  };
  const metadata: Record<string, string> = {
    "article:published_time": "published_at", "og:published_time": "published_at", datepublished: "published_at",
    pubdate: "published_at", publishdate: "published_at", "dc.date.issued": "published_at", "dcterms.issued": "published_at",
    citation_publication_date: "published_at", date: "published_at",
    "article:modified_time": "source_modified_at", datemodified: "source_modified_at", "dc.date.modified": "source_modified_at", "dcterms.modified": "source_modified_at",
  };
  $("meta[property], meta[name], meta[itemprop]").slice(0, 200).each((index, node) => {
    const element = $(node);
    const field = element.attr("property") ?? element.attr("name") ?? element.attr("itemprop") ?? "";
    const kind = metadata[field.toLowerCase()];
    if (kind) add(element.attr("content"), kind, `meta:${index}:${field}`, field.toLowerCase() === "date" ? 2 : 0);
  });
  const visit = (value: unknown, locator: string, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(value)) { value.slice(0, 100).forEach((entry, index) => visit(entry, `${locator}[${index}]`, depth + 1)); return; }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record["@graph"]) visit(record["@graph"], `${locator}.@graph`, depth + 1);
    if (record.mainEntity) visit(record.mainEntity, `${locator}.mainEntity`, depth + 1);
    const types = Array.isArray(record["@type"]) ? record["@type"] : [record["@type"]];
    if (!types.some(type => typeof type === "string" && /^(?:NewsArticle|Article|ReportageNewsArticle|BlogPosting|WebPage|RealEstateListing)$/u.test(type))) return;
    const url = typeof record.url === "string" ? record.url : typeof record["@id"] === "string" ? record["@id"] : null;
    if (url) {
      try { if (canonicalUrl(new URL(url, sourceUrl).toString()) !== canonicalUrl(sourceUrl)) return; }
      catch { return; }
    }
    for (const [field, kind] of [["datePublished", "published_at"], ["dateModified", "source_modified_at"]]) {
      if (typeof record[field!] === "string") add(record[field!] as string, kind!, `${locator}.${field}`, 10);
    }
  };
  $("script[type='application/ld+json']").slice(0, 32).each((index, node) => {
    const text = $(node).text();
    try {
      let value: unknown;
      try { value = JSON.parse(text); }
      catch { value = JSON.parse(jsonrepair(text)); }
      visit(value, `jsonld:${index}`, 0);
    } catch { /* Unrecoverable structured data is not a date. */ }
  });
  const nodes = $("body *").toArray();
  const order = new Map(nodes.map((node, index) => [node, index]));
  const heading = $("h1").filter((_index, node) => !$(node).closest(EXCLUDED).length).first().get(0);
  const headingAt = heading ? order.get(heading) ?? -1 : -1;
  const precedingHeading = heading ? $(heading).prev() : null;
  // A short preceding block can be an article dateline, but never page chrome.
  const precedingDatelineNodes = precedingHeading && heading && !$(heading).parent().is("body")
    && !precedingHeading.closest(`header, ${EXCLUDED}`).length && !precedingHeading.find(`header, ${EXCLUDED}`).length
    && precedingHeading.text().trim().length <= 160 && !precedingHeading.find("a, p, blockquote, h1, h2").length
    ? new Set([...precedingHeading.toArray(), ...precedingHeading.find("*").toArray()]) : null;
  const firstParagraph = nodes.findIndex((node, index) => index > headingAt && $(node).is("p, blockquote, [itemprop='articleBody']") && !$(node).closest(EXCLUDED).length);
  const isDateline = (node: (typeof nodes)[number]) => {
    const at = order.get(node) ?? -1;
    return headingAt >= 0 && (precedingDatelineNodes?.has(node) || at > headingAt && (firstParagraph < 0 || at < firstParagraph));
  };
  // A timestamp permalink identifies its publication even without a heading/dateline.
  // Declared page URLs cover publisher aliases, not arbitrary same-site post links.
  const pageUrls = new Set([canonicalUrl(sourceUrl)]);
  $("link[rel='canonical'], meta[property='og:url']").each((_index, node) => {
    const raw = $(node).attr("href") ?? $(node).attr("content");
    if (!raw) return;
    try {
      const url = new URL(raw, sourceUrl);
      if (url.origin === new URL(sourceUrl).origin && !url.hash) pageUrls.add(canonicalUrl(url.toString()));
    } catch { /* Invalid page identity cannot establish publication ownership. */ }
  });
  const isPublicationPermalink = (node: (typeof nodes)[number]) => {
    const element = $(node);
    if (!element.is("time[datetime]") || !element.closest("main, [role='main'], article").length) return false;
    const href = element.closest("a[href]").attr("href");
    if (!href) return false;
    try {
      const url = new URL(href, sourceUrl);
      return !url.hash && pageUrls.has(canonicalUrl(url.toString()));
    } catch { return false; }
  };
  $("time, [itemprop='datePublished'], [itemprop='dateModified']").slice(0, 100).each((index, node) => {
    const element = $(node);
    if (element.is("meta") || element.closest(EXCLUDED).length) return;
    const property = element.attr("itemprop");
    const label = `${element.attr("class") ?? ""} ${element.attr("id") ?? ""} ${element.text()}`;
    const modified = property === "dateModified" || /modified|updated|обновлен/iu.test(label);
    const kind = modified ? "source_modified_at" : property === "datePublished" || element.is("[pubdate]") || isDateline(node) || isPublicationPermalink(node) ? "published_at" : "source_date";
    const attribute = element.attr("datetime") !== undefined ? "datetime" : element.attr("content") !== undefined ? "content" : "text";
    add(attribute === "text" ? element.text() : element.attr(attribute), kind, `time:${index}:${attribute}`, 20);
  });
  $("[class*='date'], [class*='time'], [id*='date'], [id*='time']").slice(0, 200).each((index, node) => {
    const element = $(node);
    const label = `${element.attr("class") ?? ""} ${element.attr("id") ?? ""}`;
    if (!/(?:^|[-_\s])(?:date|time|published|pubdate|updated|modified|timestamp)(?:$|[-_\s])/iu.test(label) || element.closest(EXCLUDED).length || !isDateline(node)) return;
    const raw = element.text().trim();
    if (raw.length > 160 || element.find("a, p, blockquote, h1, h2, time, [itemprop]").length) return;
    add(raw, /modified|updated|обновлен/iu.test(`${label} ${raw}`) ? "source_modified_at" : "published_at", `visible:${index}`, 30);
  });
  return ranked.sort((left, right) => left.rank - right.rank).map(({ date }) => date)
    .filter((date, index, all) => all.findIndex(candidate => candidate.kind === date.kind && candidate.value === date.value && candidate.timeZone === date.timeZone) === index);
}
