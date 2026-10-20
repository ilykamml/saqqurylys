import { load, type Cheerio, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { cityAliases, matchSourceTarget, projectSearchName } from "../entity-match.js";
import { extractBuildingFacts, extractStructuredFacts } from "../facts.js";
import { normalizeText } from "../hash.js";
import type { Provenance, SourceDate, SourceIdentityMatch, SourceParticipant, SourceTarget } from "../types.js";
import { windowData } from "./krisha-data.js";
import { createImageCandidate, extractHtmlImageCandidates } from "../image-candidates.js";
import type { SourceImageCandidate } from "../types.js";

type Scope = "project" | "apartment_layout";
type StatedClass = "business" | "comfort" | "economy" | "premium" | "elite";
export type ProjectPageFact = { scope: Scope; provenance: Provenance; contextProvenance?: Provenance[] } & (
  { kind: "floors"; value: number; unit: "floor" } |
  { kind: "class"; value: StatedClass } |
  { kind: "address"; value: string } |
  { kind: "planned_completion"; value: string; precision: SourceDate["precision"] }
);
interface PageInput { html: string; sourceUrl: string; target: SourceTarget; identity?: SourceIdentityMatch }
interface Block { element: AnyNode; text: string }
interface Span { start: number; end: number }
const HEADINGS = "h1,h2,h3,h4,h5,h6";
const BLOCKS = "div,p,address,dt,dd,td,th,li,h1,h2,h3,h4,h5,h6";
const CARDS = ".layout-card,.apartment-card,[data-layout],li";
const EXCLUDED = /(?:офис\s+продаж|отдел\s+продаж|контакт\w*|реквизит\w*|sales\s+office|contact\s+us|near(?:by)?|next\s+to|close\s+to|beside|opposite|возле|около|вблизи|напротив|рядом\s+с|недалеко\s+от|поблизости\s+от|другие\s+проекты|другой\s+проект|очеред[ьи]|этап|фаза|\bphase\b)/iu;
const EDITORIAL = /(?:новост[ьи]|статья|портфолио|наши\s+проекты|все\s+проекты|\b(?:news|article|portfolio|our\s+projects)\b)/iu;
const COMPLETION = /(?:срок\s+(?:сдачи|ввода|завершения)|дата\s+(?:сдачи|ввода|завершения)|планов(?:ый|ая)\s+(?:ввод|сдача)|планируем(?:ый|ая)\s+(?:ввод|сдача)|ввод\s+в\s+эксплуатацию|handover(?:\s+date)?|completion(?:\s+date)?|пайдалануға\s+беру\s+мерзімі)/giu;
const CLASS = /(?:(?:жилой\s+комплекс|М?ЖК)\s+(бизнес|комфорт|эконом|премиум|элит)[-\s]*класс[а-я]*|класс\s*[:—–-]?\s*(бизнес|комфорт|эконом|премиум|элит)(?:[-\s]*класс[а-я]*)?)/giu;
const CLASSES: Record<string, StatedClass> = { бизнес: "business", комфорт: "comfort", эконом: "economy", премиум: "premium", элит: "elite" };
const CONSTRUCTION_ROLES: Record<string, true> = { developer: true, authorized_company: true, general_contractor: true, customer: true };

function namesTarget(value: string, target: SourceTarget): boolean {
  const source = ` ${(value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;
  return [target.projectName ?? "", ...(target.projectAliases ?? [])].map(projectSearchName).some(name => {
    const needle = (name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
    return Boolean(needle && source.includes(` ${needle} `));
  });
}
function foreignProject(value: string, target: SourceTarget): boolean {
  return [...value.matchAll(/(?:М?ЖК|жил(?:ой|ого|ом)\s+комплекс[ае]?|residential\s+complex)\s*[«"“]([^»"”\n]{2,100})[»"”]|(?:М?ЖК)\s+([\p{Lu}\p{N}][\p{L}\p{N}-]*(?:\s+[\p{Lu}\p{N}][\p{L}\p{N}-]*){0,3})/gu)]
    .some(match => !namesTarget(match[1] ?? match[2]!, target));
}
function dedicatedRoot(input: PageInput): { $: CheerioAPI; root: Cheerio<AnyNode>; cms: boolean } | undefined {
  if (input.identity?.status !== "matched" || input.identity.subject?.type !== "project" || input.identity.subject.id !== input.target.projectId) return undefined;
  const $ = load(input.html);
  const title = normalizeText($("title").first().text());
  if (!namesTarget(title, input.target) || EXCLUDED.test(title) || EDITORIAL.test(title) ||
    $("meta[property='og:type']").toArray().some(node => /article|news/iu.test($(node).attr("content") ?? "")) ||
    $("[itemtype$='/Article'],[itemtype$='/NewsArticle'],[itemtype$='/BlogPosting'],[role='article']").length ||
    /\/(?:news|novosti|blog|press|articles?|portfolio)(?:[/.+-]|$)/iu.test(new URL(input.sourceUrl).pathname) ||
    $("script[type='application/ld+json']").slice(0, 32).toArray().some(node => /"@type"\s*:\s*(?:"(?:Article|NewsArticle|BlogPosting)"|\[[^\]]*"(?:Article|NewsArticle|BlogPosting)")/iu.test($(node).text()))) return undefined;
  $("script,style,noscript,template,svg,nav,header,footer,aside,form,[role='contentinfo'],[hidden],[aria-hidden='true']").remove();
  let roots = $("main,[role='main']").filter((_index, node) => !$(node).parents("main,[role='main']").length);
  const cms = !roots.length;
  if (cms) roots = $("[data-hook='blocks-collection-content-node']");
  if (roots.length !== 1) return undefined;
  const root = roots.first();
  const h1 = root.find("h1");
  if (h1.length !== 1 || !namesTarget(h1.text(), input.target) || EXCLUDED.test(h1.text()) || root.is("article,[itemprop='articleBody']") ||
    root.parents("article,[itemprop='articleBody']").length || root.find("article,[itemprop='articleBody']").length) return undefined;
  const objects = root.find(".project-card,[data-project-id],[itemtype$='/ApartmentComplex'],[itemtype$='/Residence']");
  if (objects.length > 1 || objects.toArray().some(node => !namesTarget($(node).text(), input.target)) ||
    root.find(HEADINGS).toArray().some(node => foreignProject($(node).text(), input.target))) return undefined;
  return { $, root, cms };
}

function pageBlocks($: CheerioAPI, group: Cheerio<AnyNode>): Block[] {
  return group.find(BLOCKS).addBack(BLOCKS).filter((_index, node) => !$(node).find(BLOCKS).length)
    .toArray().map(element => ({ element, text: normalizeText($(element).text()) })).filter(block => Boolean(block.text));
}

function pageProvenance($: CheerioAPI, root: Cheerio<AnyNode>, sourceUrl: string) {
  const elements = new Map(root.find("*").addBack().toArray().map((node, index) => [node, index]));
  return (block: Block, start = 0, end = block.text.length): Provenance => {
    const id = $(block.element).closest("[id]").attr("id");
    return { sourceUrl, locator: `${id ? `html:id:${id}` : "html:project-root"}:element:${elements.get(block.element)}:text:offset:${start}-${end}`, quote: block.text.slice(start, end) };
  };
}

/** Stop at the house number: neither address values nor citations inherit trailing contacts. */
function addressSpan(text: string, target: SourceTarget): Span | undefined {
  const matches = [...text.matchAll(/(?:^|[,\s])((?:ул\.|улица|пр\.|проспект|переулок|пер\.|шоссе|бульвар|бул\.|көшесі|көше|даңғылы|street|avenue)\s+[\p{L}\p{N}][\p{L}\p{N} .«»"'’–-]{0,100}?(?:,\s*|\s+)(?:д(?:ом)?\.?\s*)?\d{1,5}[а-яa-z]?(?:\s*\/\s*\d{1,4}[а-яa-z]?)?)(?=$|\s*[,;.!?])(?![\p{L}\p{N}])/giu)];
  if (matches.length !== 1) return undefined;
  const match = matches[0]!;
  let start = match.index + match[0].length - match[1]!.length;
  const end = start + match[1]!.length;
  const prefixStart = /^(?:адрес(?:\s+проекта)?|address)\s*:\s*/iu.exec(text)?.[0].length ?? 0;
  const prefix = text.slice(prefixStart, start).trim().replace(/,\s*$/u, "").replace(/^(?:г\.|город)\s*/iu, "");
  if (cityAliases(target.city).some(city => city.toLowerCase() === prefix.toLowerCase())) start = prefixStart;
  return { start, end };
}

/**
 * Only a smallest DOM block with its own project identity may supply construction roles.
 * Keep the complete paragraph (including a role after the city sentence), never main/footer
 * inheritance. Contact-bearing or editorial blocks are rejected instead of quoted publicly.
 */
export function extractProjectPageParticipants(input: PageInput): SourceParticipant[] {
  const page = dedicatedRoot(input);
  if (!page) return [];
  const { $, root } = page;
  const provenance = pageProvenance($, root, input.sourceUrl);
  const elements = new Map(root.find("*").addBack().toArray().map((node, index) => [node, index]));
  const headings = root.find(HEADINGS).toArray();
  let headingIndex = 0;
  let rejectedSection = false;
  const seen = new Set<string>();
  const participants: SourceParticipant[] = [];
  for (const block of pageBlocks($, root)) {
    while (headingIndex < headings.length && elements.get(headings[headingIndex]!)! < elements.get(block.element)!) {
      const text = $(headings[headingIndex++]!).text();
      rejectedSection = EXCLUDED.test(text) || EDITORIAL.test(text);
    }
    if (block.text.length > 1_200 || EXCLUDED.test(block.text) || EDITORIAL.test(block.text) || foreignProject(block.text, input.target) ||
      /(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)(?:\+7|8)[\s(]*\d{3}[)\s-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)|\b(?:ИИН|IIN)\s*:?\s*\d{12})/iu.test(block.text)) continue;
    if (rejectedSection) continue;
    if (!namesTarget(block.text, input.target)) continue;
    const identity = matchSourceTarget(block.text, input.target, input.sourceUrl, "publication");
    if (identity.status !== "matched" || identity.subject?.type !== "project" || identity.subject.id !== input.target.projectId) continue;
    for (const participant of extractStructuredFacts({ text: block.text, sourceUrl: input.sourceUrl }).participants) {
      if (!participant.name) continue;
      const role = participant.role;
      if (!CONSTRUCTION_ROLES[role]) continue;
      const key = `${participant.name}|${participant.bin}|${role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      participants.push({ ...participant, role, provenance: provenance(block) });
    }
  }
  return participants;
}

/**
 * Named assertions must own their project paragraph/list row. A document-level city
 * match may corroborate that row, but never lends it a neighbor's company or role.
 */
export function extractNamedProjectParticipants(input: PageInput): SourceParticipant[] {
  if (input.identity?.status !== "matched" || input.identity.subject?.type !== "project" || input.identity.subject.id !== input.target.projectId) return [];
  const $ = load(input.html);
  const elements = new Map($("*").toArray().map((node, index) => [node, index]));
  $("script,style,noscript,template,svg,nav,header,footer,aside,form,[role='contentinfo'],[hidden],[aria-hidden='true']").remove();
  const participants: SourceParticipant[] = [];
  const seen = new Set<string>();
  const headings = $(HEADINGS).toArray();
  let headingIndex = 0;
  let rejectedSection = false;
  for (const block of pageBlocks($, $("body"))) {
    while (headingIndex < headings.length && elements.get(headings[headingIndex]!)! < elements.get(block.element)!) {
      const heading = $(headings[headingIndex++]!).text();
      rejectedSection = EXCLUDED.test(heading) || /конфиденциальност|персональн[\p{L}]*\s+данн|privacy/iu.test(heading);
    }
    if (rejectedSection) continue;
    const element = $(block.element).clone();
    element.find("br").replaceWith("\u2028");
    for (const [rowIndex, raw] of element.text().split("\u2028").entries()) {
      const row = normalizeText(raw);
      if (!row || row.length > 1_200 || !namesTarget(row, input.target) || EXCLUDED.test(row) || foreignProject(row, input.target) ||
        /(?:политик[\p{L}]*\s+конфиденциальност|персональн[\p{L}]*\s+данн|privacy|data\s+processor|https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)(?:\+7|8)[\s(]*\d{3}[)\s-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)|\b(?:ИИН|IIN)\s*:?\s*\d{12})/iu.test(row)) continue;
      const identity = matchSourceTarget(row, input.target, input.sourceUrl, "publication");
      if (identity.status === "unrelated" || identity.reasons.some(reason => reason.includes("competing same-name"))) continue;
      for (const participant of extractStructuredFacts({ text: row, sourceUrl: input.sourceUrl }).participants) {
        if (!participant.name) continue;
        const start = Number(participant.provenance.locator.split(":").at(-1));
        const prefix = row.slice(0, start);
        const role = participant.role === "mentioned" ? null :
          /(?<!\p{L})(?:истец|талап\s+қоюшы|ответчик|жауапкер|третье\s+лицо|үшінші\s+тұлға|уполномоченная\s+компания|уәкілетті\s+компания|застройщик(?:ом|а)?|девелопер(?:ом|а)?|developer|құрылыс\s+салушы|генподрядчик|генеральный\s+подрядчик|бас\s+мердігер|заказчик|тапсырыс\s+беруші)\s*(?:(?:проекта|комплекса)\s*)?(?::|[-—–]|является|выступает)?\s*$/iu.exec(prefix);
        const from = role?.index ?? start;
        const to = start + participant.name.length;
        const key = `${participant.name}|${participant.bin}|${participant.role}`;
        if (seen.has(key)) continue;
        seen.add(key);
        participants.push({ ...participant, provenance: { sourceUrl: input.sourceUrl,
          locator: `html:element:${elements.get(block.element)}:row:${rowIndex}:text:offset:${from}-${to}`, quote: row.slice(from, to) } });
      }
    }
  }
  return participants;
}

/** A query match alone never opens body-wide inheritance or a developer traversal. */
export function isDedicatedProjectPage(input: PageInput): boolean { return dedicatedRoot(input) !== undefined; }

/** A source-reported status belongs to its own small named card, never to the whole page. */
export function extractProjectPageStatus(input: PageInput): { value: string; provenance: Provenance; contextProvenance: Provenance[] } | undefined {
  if (input.identity?.status !== "matched" || input.identity.subject?.type !== "project" || input.identity.subject.id !== input.target.projectId) return undefined;
  const $ = load(input.html);
  $("script,style,noscript,template,svg,nav,header,footer,aside,form,[hidden],[aria-hidden='true']").remove();
  const headings = $("h1").filter((_index, node) => namesTarget(normalizeText($(node).text()), input.target));
  if (headings.length !== 1) return undefined;
  const heading = headings.first();
  if (heading.parents("article,[role='article'],[itemprop='articleBody']").length ||
    $("meta[property='og:type']").toArray().some(node => /article|news/iu.test($(node).attr("content") ?? ""))) return undefined;
  const status = /^(?:\d{1,3}\s+дом(?:а|ов)?\s+сдан(?:о|ы)?(?:\s+в\s+(?:19|20)\d{2})?|(?:жилой\s+комплекс|объект|дом)\s+введ[её]н\s+в\s+эксплуатацию|сдан(?:\s+в\s+(?:19|20)\d{2})?|строится|строящийся|строительство\s+приостановлено)$/iu;
  for (const node of heading.parents().toArray()) {
    const group = $(node);
    if (group.is("body,html,article,[role='article'],[itemprop='articleBody']")) break;
    const blocks = pageBlocks($, group);
    const text = blocks.map(block => block.text).join("\n");
    if (text.length > 1_200 || group.find("h1").length !== 1) break;
    const addresses = blocks.filter(block => addressSpan(block.text, input.target));
    if (addresses.length !== 1 || !cityAliases(input.target.city).some(city => text.toLowerCase().includes(city.toLowerCase()))) continue;
    // The first identity-owning card is the boundary, even when it has no status.
    // Never climb into siblings or borrow a house/phase section's unqualified status.
    if (group.find("h2,h3,h4,h5,h6").length || EXCLUDED.test(text) || foreignProject(text, input.target) ||
      blocks.some(block => /(?:^не$|\bnot\b|планов|планиру|ожида|будет|предполага|прогноз|рекоменду|\?)/iu.test(block.text))) return undefined;
    const candidates = blocks.filter(block => status.test(block.text));
    if (candidates.length !== 1) return undefined;
    const localIdentity = matchSourceTarget(text, input.target, input.sourceUrl);
    if (localIdentity.status !== "matched" || localIdentity.subject?.type !== "project" || localIdentity.subject.id !== input.target.projectId) return undefined;
    const provenance = pageProvenance($, group, input.sourceUrl);
    return { value: candidates[0]!.text, provenance: provenance(candidates[0]!),
      contextProvenance: [provenance({ element: heading[0]!, text: normalizeText(heading.text()) }), provenance(addresses[0]!)] };
  }
  return undefined;
}

/** Small, source-backed claim collection; DOM completion claims deliberately never become deadline revisions. */
export function extractProjectPageFacts(input: PageInput): ProjectPageFact[] {
  const page = dedicatedRoot(input);
  if (!page) return [];
  const { $, root, cms } = page;
  const blocks = (group: Cheerio<AnyNode>) => pageBlocks($, group);
  const provenance = pageProvenance($, root, input.sourceUrl);
  const facts: ProjectPageFact[] = [];
  const unsafe = (value: string) => EXCLUDED.test(value) || foreignProject(value, input.target);
  const dates = (block: Block) => extractStructuredFacts({ text: block.text, sourceUrl: input.sourceUrl }).dates.map(date => {
    const offset = /^page:1:text:(\d+)-(\d+)$/u.exec(date.provenance.locator)!;
    return { date, block, start: Number(offset[1]), end: Number(offset[2]) };
  });
  const completions = (values: Block[], scope: Scope): ProjectPageFact[] => {
    const tokens = values.flatMap(dates);
    const labels = values.flatMap(block => [...block.text.matchAll(COMPLETION)].map(match => ({ block, start: match.index, end: match.index + match[0].length })));
    if (tokens.length !== 1 || labels.length !== 1) return [];
    const token = tokens[0]!;
    const label = labels[0]!;
    return [{ kind: "planned_completion", value: token.date.value, precision: token.date.precision, scope,
      provenance: provenance(token.block, token.start, token.end), contextProvenance: [provenance(label.block, label.start, label.end)] }];
  };
  const signedClaims = (group: Cheerio<AnyNode>, scope: Scope): ProjectPageFact[] => {
    let explicit = false;
    const paired = group.find("dt,tr").addBack("dt,tr").toArray().flatMap(node => {
      const row = $(node);
      if (![...row.text().matchAll(COMPLETION)].length) return [];
      explicit = true;
      const values = row.is("dt") ? row.next("dd") : row;
      return completions(row.is("dt") ? [...blocks(row), ...blocks(values)] : blocks(row), scope);
    });
    return explicit ? paired : completions(blocks(group), scope);
  };
  const primaryFacts = (group: Cheerio<AnyNode>): ProjectPageFact[] => {
    const values = blocks(group);
    if (!values.length || values.length > 16) return [];
    const claims = signedClaims(group, "project");
    const found: ProjectPageFact[] = [];
    for (const block of values) {
      const used: Span[] = [];
      for (const fact of extractBuildingFacts({ text: block.text, sourceUrl: input.sourceUrl })) {
        const offset = /^text:offset:(\d+)-(\d+)$/u.exec(fact.provenance.locator)!;
        const span = { start: Number(offset[1]), end: Number(offset[2]) };
        used.push(span);
        if (fact.kind === "floors") found.push({ kind: "floors", value: fact.value, unit: "floor", scope: "project", provenance: provenance(block, span.start, span.end) });
      }
      for (const match of block.text.matchAll(CLASS)) {
        used.push({ start: match.index, end: match.index + match[0].length });
        found.push({ kind: "class", value: CLASSES[(match[1] ?? match[2])!.toLowerCase()]!, scope: "project", provenance: provenance(block, match.index, match.index + match[0].length) });
      }
      const tokens = dates(block);
      if (tokens.length && !claims.length) return [];
      used.push(...tokens, ...[...block.text.matchAll(COMPLETION)].map(match => ({ start: match.index, end: match.index + match[0].length })));
      let remaining = block.text;
      for (const span of used.sort((a, b) => b.start - a.start)) remaining = remaining.slice(0, span.start) + " ".repeat(span.end - span.start) + remaining.slice(span.end);
      if (remaining.replace(/(?:года|год|г\.|жыл|этажность|класс)/giu, "").replace(/[\s\p{P}]/gu, "")) return [];
    }
    return [...found, ...claims];
  };
  const locationFacts = (group: Cheerio<AnyNode>): ProjectPageFact[] => {
    const candidates = blocks(group).flatMap(block => {
      if (block.text.length > 240 || unsafe(block.text)) return [];
      const span = addressSpan(block.text, input.target);
      return span ? [{ block, span }] : [];
    });
    if (candidates.length !== 1) return [];
    const { block, span } = candidates[0]!;
    return [{ kind: "address", value: block.text.slice(span.start, span.end), scope: "project", provenance: provenance(block, span.start, span.end) }];
  };
  const layoutFacts = (group: Cheerio<AnyNode>, record: boolean): ProjectPageFact[] => {
    const cards = group.find(CARDS).addBack(CARDS).filter((_index, node) => !$(node).find(CARDS).length);
    if (cards.length) return cards.toArray().flatMap(node => unsafe($(node).text()) ? [] : signedClaims($(node), "apartment_layout"));
    if (!record || !/(?:количество\s+комнат|квадратура|планировк|однокомнатн|двухкомнатн|тр[её]хкомнатн|пентхаус)/iu.test(group.text())) return [];
    return signedClaims(group, "apartment_layout");
  };
  type Section = "primary" | "location" | "layout" | "none";
  const section = (heading: Cheerio<AnyNode>): Section => {
    const value = normalizeText(heading.text());
    if (unsafe(value)) return "none";
    if (heading.is("h1")) return "primary";
    if (/^(?:локация|расположение|местоположение|адрес(?:\s+проекта)?|location|project\s+address)$/iu.test(value)) return "location";
    if (/(?:планировк|apartment\s+layouts?|floor\s+plans?)/iu.test(value)) return "layout";
    return "none";
  };
  let primaryFound = false;
  const visit = (container: Cheerio<AnyNode>, initial: Section, depth: number, initialContext?: Provenance) => {
    if (depth > 8) return;
    let current = initial;
    let context = initialContext;
    const groups = cms && depth === 0 ? container.children("[data-record-type]") : container.children();
    for (const node of groups.slice(0, 150).toArray()) {
      const group = $(node);
      if (group.is(HEADINGS)) {
        current = section(group);
        context = provenance({ element: node, text: normalizeText(group.text()) });
        continue;
      }
      const headings = group.find(HEADINGS);
      if (headings.length && !cms) {
        visit(group, current, depth + 1, context);
        current = "none"; // A new section also ends the preceding sibling's inherited subject.
        context = undefined;
        continue;
      }
      if (headings.length) {
        current = headings.length === 1 ? section(headings.first()) : "none";
        context = headings.length === 1 ? provenance({ element: headings[0]!, text: normalizeText(headings.first().text()) }) : undefined;
      }
      const value = normalizeText(group.text());
      if (!value || value.length > 6_000) continue;
      if (unsafe(value)) {
        if (!headings.length) { current = "none"; context = undefined; }
        continue;
      }
      let extracted: ProjectPageFact[] = [];
      if (current === "primary" && !primaryFound && !headings.length) {
        extracted = primaryFacts(group);
        if (extracted.length) primaryFound = true;
      } else if (current === "location") extracted = locationFacts(group);
      else if (current === "layout") extracted = layoutFacts(group, cms);
      facts.push(...extracted.map(fact => context ? { ...fact, contextProvenance: [...(fact.contextProvenance ?? []), context] } : fact));
    }
  };
  visit(root, "none", 0);
  return facts.filter((fact, index, all) => all.findIndex(other => other.kind === fact.kind && other.scope === fact.scope && other.value === fact.value && other.provenance.locator === fact.provenance.locator) === index);
}

export interface NativeCataloguePart {
  /** Publisher-local identity, never an internal projectPartId or a cross-source join key. */
  sourcePartId: string;
  name?: string;
  nameProvenance?: Provenance;
  address?: string;
  addressProvenance?: Provenance;
  status?: string;
  statusProvenance?: Provenance;
  completion?: { year: number; quarter?: number };
  completionProvenance?: Provenance;
  floors?: number;
  geometry?: { type: "Point"; coordinates: [number, number] } | { type: "Polygon"; coordinates: [number, number][][] };
  geometryProvenance?: Provenance;
  provenance: Provenance;
}
export interface NativeHousingCatalogue {
  provider: "korter" | "kn";
  sourceUrl: string;
  sourceProjectId?: string;
  name: string;
  nameProvenance?: Provenance;
  city?: string;
  cityProvenance?: Provenance;
  address?: string;
  status?: string;
  developers: string[];
  developerProvenance?: Provenance[];
  parts: NativeCataloguePart[];
  images: SourceImageCandidate[];
  provenance: Provenance;
}

/** Only project cards: apartment/sale paths remain ordinary material, not catalogues. */
export function housingCatalogueProvider(sourceUrl: string): NativeHousingCatalogue["provider"] | undefined {
  let url: URL;
  try { url = new URL(sourceUrl); } catch { return undefined; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  let path: string;
  try { path = decodeURIComponent(url.pathname).replace(/\/$/u, ""); } catch { return undefined; }
  if (["korter.kz", "www.korter.kz"].includes(url.hostname) && /^\/жк-[^/]+$/iu.test(path)) return "korter";
  if (["kn.kz", "www.kn.kz"].includes(url.hostname) && /^\/zhilye-kompleksy\/[^/]+\/[^/]+$/u.test(path)) return "kn";
  return undefined;
}

function nativeObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function nativeText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? normalizeText(value).slice(0, 500) : undefined;
}
function nativePoint(latitude: unknown, longitude: unknown): [number, number] | undefined {
  return typeof latitude === "number" && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 &&
    typeof longitude === "number" && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180 ? [longitude, latitude] : undefined;
}

/** A retained native card cannot change a sale URL's classification. */
export function isNativeHousingCatalogueCard(sourceUrl: string, value: unknown): boolean {
  const provider = housingCatalogueProvider(sourceUrl);
  const catalogue = nativeObject(value);
  if (!provider || catalogue.provider !== provider || !nativeText(catalogue.name) || typeof catalogue.sourceUrl !== "string") return false;
  try { return new URL(catalogue.sourceUrl).href === new URL(sourceUrl).href; } catch { return false; }
}

/** Read only known own-card fields; nearby houses, interface state and contacts are excluded.
 * Geometry/status/date are source-reported part facets, not legal commissioning or entity resolution.
 */
export function extractNativeHousingCatalogue(html: string, sourceUrl: string): NativeHousingCatalogue | undefined {
  const provider = housingCatalogueProvider(sourceUrl);
  if (!provider) return undefined;
  const $ = load(html);
  const parts: NativeCataloguePart[] = [];
  if (provider === "korter") {
    let state: Record<string, unknown>;
    try { state = windowData($, "INITIAL_STATE"); } catch { return undefined; }
    const card = nativeObject(state.buildingLandingStore);
    const main = nativeObject(card.main);
    const name = nativeText(main.name);
    if (!name || !Number.isSafeInteger(card.buildingId)) return undefined;
    const developerFields = (Array.isArray(main.developers) ? main.developers : []).flatMap((value, index) => {
      const name = nativeText(nativeObject(value).name);
      return name ? [{ name, provenance: { sourceUrl, locator: `json:window.INITIAL_STATE.buildingLandingStore.main.developers[${index}].name`, quote: name } }] : [];
    });
    const houses = nativeObject(card.houses).houses;
    const mapHouses = nativeObject(card.map).houses;
    const mapById = new Map((Array.isArray(mapHouses) ? mapHouses : []).slice(0, 200).map(value => {
      const house = nativeObject(value);
      return [house.houseId, house] as const;
    }));
    for (const value of (Array.isArray(houses) ? houses : []).slice(0, 200)) {
      const house = nativeObject(value);
      if (!Number.isSafeInteger(house.houseId)) continue;
      const sourcePartId = String(house.houseId);
      const partProvenance: Provenance = { sourceUrl, locator: `json:window.INITIAL_STATE.buildingLandingStore.houses[houseId=${sourcePartId}]` };
      const part: NativeCataloguePart = { sourcePartId, provenance: partProvenance,
        ...(nativeText(house.name) ? { name: nativeText(house.name), nameProvenance: { ...partProvenance, locator: `${partProvenance.locator}.name`, quote: nativeText(house.name)! } } : {}),
        ...(nativeText(house.address) ? { address: nativeText(house.address), addressProvenance: { ...partProvenance, locator: `${partProvenance.locator}.address`, quote: nativeText(house.address)! } } : {}),
        ...(nativeText(house.constructionStatus) ? { status: nativeText(house.constructionStatus),
          statusProvenance: { ...partProvenance, locator: `${partProvenance.locator}.constructionStatus`, quote: nativeText(house.constructionStatus)! } } : {}) };
      if (typeof house.endYear === "number" && Number.isInteger(house.endYear) && house.endYear >= 1900 && house.endYear <= 2200) {
        part.completion = { year: house.endYear,
          ...(typeof house.endQuarter === "number" && Number.isInteger(house.endQuarter) && house.endQuarter >= 1 && house.endQuarter <= 4 ? { quarter: house.endQuarter } : {}) };
        part.completionProvenance = { ...partProvenance, locator: `${partProvenance.locator}.endYear`, quote: String(house.endYear) };
      }
      if (typeof house.floorCount === "number" && Number.isInteger(house.floorCount) && house.floorCount > 0 && house.floorCount <= 200) part.floors = house.floorCount;
      const polygon = mapById.get(house.houseId)?.polygon;
      if (typeof polygon === "string") {
        // Native Korter pairs are latitude,longitude; GeoJSON requires longitude,latitude.
        try {
          const raw: unknown = JSON.parse(polygon);
          if (Array.isArray(raw) && raw.length >= 3 && raw.length <= 500) {
            const ring = raw.map(pair => Array.isArray(pair) && pair.length === 2 ? nativePoint(pair[0], pair[1]) : undefined);
            if (ring.every((point): point is [number, number] => point !== undefined)) {
              const first = ring[0]!;
              const last = ring[ring.length - 1]!;
              if (first[0] !== last[0] || first[1] !== last[1]) ring.push([...first]);
              part.geometry = { type: "Polygon", coordinates: [ring] };
              part.geometryProvenance = { sourceUrl, locator: `json:window.INITIAL_STATE.buildingLandingStore.map.houses[houseId=${sourcePartId}].polygon`, quote: polygon };
            }
          }
        } catch { /* A malformed polygon does not discard the house's other fields. */ }
      }
      parts.push(part);
    }
    const images = (Array.isArray(nativeObject(card.gallery).images) ? nativeObject(card.gallery).images as unknown[] : [])
      .slice(0, 100).flatMap((value, index) => {
        const image = nativeObject(value);
        if (image.imageType !== "photo" || typeof image.src !== "string") return [];
        const candidate = createImageCandidate(image.src, sourceUrl, { placement: "project_gallery",
          provenance: { sourceUrl, locator: `json:window.INITIAL_STATE.buildingLandingStore.gallery.images[${index}].src` } });
        return candidate ? [candidate] : [];
      });
    const city = nativeText(main.mainGeoObjectNominative);
    return { provider, sourceUrl, sourceProjectId: String(card.buildingId), name,
      nameProvenance: { sourceUrl, locator: "json:window.INITIAL_STATE.buildingLandingStore.main.name", quote: name },
      ...(city ? { city, cityProvenance: { sourceUrl, locator: "json:window.INITIAL_STATE.buildingLandingStore.main.mainGeoObjectNominative", quote: city } } : {}),
      ...(nativeText(main.address) ? { address: nativeText(main.address) } : {}),
      ...(nativeText(main.constructionStatus) ? { status: nativeText(main.constructionStatus) } : {}),
      developers: [...new Set(developerFields.map(field => field.name))],
      developerProvenance: developerFields.map(field => field.provenance),
      parts, images, provenance: { sourceUrl, locator: "json:window.INITIAL_STATE.buildingLandingStore" } };
  }
  const root = $('[data-controller~="complex-map"]');
  const aside = $(".kn-complex-aside");
  const name = nativeText($("h1").first().text());
  if (root.length !== 1 || aside.length !== 1 || !name) return undefined;
  root.find('[data-complex-map-target~="point"][data-map]').each((_index, node) => {
    let value: unknown;
    try { value = JSON.parse($(node).attr("data-map") ?? ""); } catch { return; }
    for (const row of (Array.isArray(value) ? value : [value]).slice(0, 200)) {
      const house = nativeObject(row);
      if (house.name !== "building" || typeof house.geoId !== "string" || !/^building-\d+$/u.test(house.geoId)) continue;
      const point = nativePoint(house.latitude, house.longitude);
      const content = load(typeof house.content === "string" ? house.content : "");
      const lines = content("body").children().find(".col-12").toArray().map(element => normalizeText(content(element).text())).filter(Boolean);
      const completion = lines.map(line => /^Сдан:\s*((?:19|20|21)\d{2})$/u.exec(line)).find(Boolean);
      const address = lines[0] && !/^Сдан:/u.test(lines[0]) ? lines[0] : undefined;
      const partProvenance = { sourceUrl, locator: `html:[data-map][geoId=${house.geoId}]`, quote: lines.join("; ") };
      const completionProvenance = completion ? { ...partProvenance, locator: `${partProvenance.locator}:completion` } : undefined;
      parts.push({ sourcePartId: house.geoId, ...(address ? { address, addressProvenance: partProvenance } : {}),
        ...(completion ? { status: "Сдан", statusProvenance: completionProvenance, completion: { year: Number(completion[1]) },
          completionProvenance } : {}),
        ...(point ? { geometry: { type: "Point", coordinates: point } as const,
          geometryProvenance: { sourceUrl, locator: `html:[data-map][geoId=${house.geoId}]:latitude,longitude`, quote: `${house.latitude},${house.longitude}` } } : {}),
        provenance: partProvenance });
    }
  });
  const fields = new Map<string, string>();
  aside.find("div").each((_index, node) => {
    const label = normalizeText($(node).text());
    if (label === "Статус" || label === "Застройщик") {
      const value = normalizeText($(node).next().text());
      if (value) fields.set(label, value);
    }
  });
  const developer = fields.get("Застройщик");
  return { provider, sourceUrl, name, nameProvenance: { sourceUrl, locator: "html:h1", quote: name },
    ...(fields.get("Статус") ? { status: fields.get("Статус") } : {}),
    developers: developer ? [developer] : [],
    developerProvenance: developer ? [{ sourceUrl, locator: "html:.kn-complex-aside:Застройщик", quote: developer }] : [], parts,
    images: extractHtmlImageCandidates(html, sourceUrl, { regionSelector: ".knSwiperThumbs", placement: "project_gallery", includeMetadata: false }),
    provenance: { sourceUrl, locator: 'html:[data-controller~="complex-map"]' } };
}
