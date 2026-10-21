import type { Provenance, SourceIdentityMatch, SourceRecord, SourceTarget } from "./types.js";

interface Token { value: string; start: number; end: number }
interface Span { start: number; end: number }

const STRING_FIELDS = ["projectId", "companyId", "projectName", "city", "address"] as const;
const LIST_FIELDS = ["projectAliases", "developerNames", "bins", "cadastralNumbers", "sourceUrls"] as const;
const CITY_GROUPS = [
  ["Усть-Каменогорск", "Усть-Каменогорске", "Усть-Каменогорска", "Өскемен", "Өскеменде", "Өскемендегі", "Өскемена", "Оскемен", "Оскемене", "Ускемен", "Oskemen", "Ust Kamenogorsk"],
  ["Астана", "Астане", "Астаны", "Astana", "Нур-Султан", "Нур-Султане", "Нур-Султана", "Nur Sultan"],
  ["Алматы", "Almaty", "Алма-Ата", "Алма-Ате", "Алма-Аты"],
  ["Шымкент", "Шымкенте", "Шымкента", "Shymkent", "Чимкент", "Чимкенте"],
  ["Караганда", "Караганде", "Караганды", "Қарағанды", "Karaganda"],
  ["Актобе", "Ақтөбе", "Aktobe"], ["Атырау", "Atyrau"], ["Актау", "Ақтау", "Aktau"],
  ["Павлодар", "Павлодаре", "Павлодара", "Pavlodar"], ["Семей", "Семее", "Семея", "Semey", "Семипалатинск", "Семипалатинске"],
  ["Костанай", "Костанае", "Костаная", "Қостанай", "Kostanay"], ["Кокшетау", "Көкшетау", "Kokshetau"],
  ["Петропавловск", "Петропавловске", "Петропавловска", "Петропавл", "Petropavlovsk"],
  ["Тараз", "Таразе", "Тараза", "Taraz"], ["Талдыкорган", "Талдыкоргане", "Талдықорған", "Taldykorgan"],
  ["Туркестан", "Туркестане", "Түркістан", "Turkistan"], ["Жезказган", "Жезказгане", "Жезқазған", "Zhezkazgan"],
  ["Уральск", "Уральске", "Уральска", "Орал", "Oral", "Uralsk"], ["Кызылорда", "Кызылорде", "Қызылорда", "Kyzylorda"],
];
const ADDRESS_WORDS: Record<string, true> = Object.fromEntries(["пр", "просп", "проспект", "проспекте", "проспекта", "ул", "улица", "улице", "улицы", "д", "дом", "дома", "по", "адрес", "адресу", "даңғылы", "көшесі"].map((word) => [word, true]));
const STREET_WORDS: Record<string, true> = Object.fromEntries(["пр", "просп", "проспект", "проспекте", "проспекта", "ул", "улица", "улице", "улицы", "даңғылы", "көшесі"].map((word) => [word, true]));

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseTarget(value: unknown): SourceTarget | undefined {
  if (!object(value)) return undefined;
  const target: SourceTarget = {};
  for (const key of STRING_FIELDS) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== "string" || !field.trim() || field.length > 2_000) return undefined;
    target[key] = field.trim();
  }
  for (const key of LIST_FIELDS) {
    const field = value[key];
    if (field === undefined) continue;
    if (!Array.isArray(field) || field.length > 100 || !field.every((entry: unknown) => typeof entry === "string" && entry.trim().length > 0 && entry.length <= 2_000)) return undefined;
    const entries: string[] = field.map((entry: string) => entry.trim());
    if (key === "bins" && entries.some((entry) => !/^\d{12}$/.test(entry))) return undefined;
    target[key] = [...new Set(entries)];
  }
  if (value.projectScope !== undefined) {
    if (value.projectScope !== "whole_complex" && value.projectScope !== "explicit_part") return undefined;
    target.projectScope = value.projectScope;
  }
  if (value.point !== undefined) {
    if (!Array.isArray(value.point) || value.point.length !== 2 || !value.point.every(coordinate => typeof coordinate === "number" && Number.isFinite(coordinate))
      || Math.abs(value.point[0]) > 180 || Math.abs(value.point[1]) > 90) return undefined;
    target.point = [value.point[0], value.point[1]];
  }
  if (value.companies !== undefined) {
    if (!Array.isArray(value.companies) || value.companies.length > 100) return undefined;
    const companies: NonNullable<SourceTarget["companies"]> = [];
    for (const entry of value.companies) {
      if (!object(entry) || typeof entry.id !== "string" || !entry.id.trim() || entry.id.length > 2_000 ||
        !Array.isArray(entry.names) || !entry.names.every((name: unknown) => typeof name === "string" && name.trim().length > 0 && name.length <= 2_000) ||
        !Array.isArray(entry.bins) || !entry.bins.every((bin: unknown) => typeof bin === "string" && /^\d{12}$/.test(bin))) return undefined;
      companies.push({ id: entry.id.trim(), names: entry.names.map((name: string) => name.trim()), bins: [...new Set<string>(entry.bins)] });
    }
    target.companies = companies;
  }
  return Object.keys(target).length ? target : undefined;
}

/** Targets are private query context, never source evidence. Invalid persisted shapes are not used. */
export function sourceTargetFromRecord(record: SourceRecord): SourceTarget | undefined {
  return parseTarget(record.data?.target);
}

function tokens(text: string): Token[] {
  return [...text.matchAll(/[\p{L}]+|\p{N}+/gu)].map((match) => ({ value: match[0].normalize("NFKC").toLowerCase().replace(/ё/g, "е"), start: match.index, end: match.index + match[0].length }));
}

function phrases(haystack: Token[], value: string): Span[] {
  const needle = tokens(value).map((token) => token.value);
  if (!needle.length) return [];
  const spans: Span[] = [];
  for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    if (!needle.every((word, offset) => haystack[index + offset]!.value === word)) continue;
    const first = haystack[index]!;
    const last = haystack[index + needle.length - 1]!;
    // Splitting letters and digits permits fused street/house notation, not partial entity names.
    if (index > 0 && haystack[index - 1]!.end === first.start || index + needle.length < haystack.length && last.end === haystack[index + needle.length]!.start) continue;
    spans.push({ start: first.start, end: last.end });
  }
  return spans;
}

export function cityAliases(city: string | undefined): string[] {
  if (!city) return [];
  const key = tokens(city).map((token) => token.value).join(" ");
  return CITY_GROUPS.find((group) => group.some((alias) => tokens(alias).map((token) => token.value).join(" ") === key)) ?? [city];
}
/** Recognize only explicit mentions from the known locality alias inventory, excluding the target city's aliases. */
export function hasExplicitConflictingCity(value: string, targetCity: string | undefined): boolean {
  if (!targetCity) return false;
  const cities = cityAliases(targetCity);
  const haystack = tokens(value);
  return CITY_GROUPS.filter(group => !group.some(name => cities.includes(name)))
    .some(group => citySpans(value, haystack, group).length > 0);
}

function allSpans(haystack: Token[], names: string[]): Span[] {
  return names.flatMap((name) => phrases(haystack, name));
}
function projectNameSpans(text: string, haystack: Token[], names: string[]): Span[] {
  const exact = allSpans(haystack, names);
  for (const name of names) {
    const target = tokens(name);
    if (target.length !== 1 || !/^\p{L}{6,}$/u.test(target[0]!.value)) continue;
    for (let start = 0; start < haystack.length; start += 1) {
      let joined = "";
      for (let end = start; end < haystack.length && end < start + target[0]!.value.length; end += 1) {
        const token = haystack[end]!;
        if (!/^\p{L}+$/u.test(token.value) || end > start && !/^[^\S\r\n]+$/u.test(text.slice(haystack[end - 1]!.end, token.start))) break;
        joined += token.value;
        if (joined.length > target[0]!.value.length) break;
        if (end > start && joined === target[0]!.value) {
          const previous = haystack[start - 1];
          const next = haystack[end + 1];
          if ((!previous || previous.end !== haystack[start]!.start) && (!next || token.end !== next.start))
            exact.push({ start: haystack[start]!.start, end: token.end });
        }
      }
    }
  }
  return exact;
}


function citySpans(text: string, haystack: Token[], names: string[]): Span[] {
  // Case-folded aliases can also be ordinary prose words. Lowercase mentions need a locality cue.
  return allSpans(haystack, names).filter((span) => /\p{Lu}/u.test(text[span.start]!)
    || /(?:^|[^\p{L}])(?:г\.|гор\.|город(?:е|а)?|село|селе|села|пос[её]лок|пос[её]лке|пос[её]лка|в|во|из|city|in|from)\s*$/iu
      .test(text.slice(Math.max(0, span.start - 40), span.start)));
}

function localSpan(text: string, span: Span): Span {
  // Sentence/paragraph boundaries keep a second city's same-named project out of the match.
  const start = Math.max(0, span.start - 400);
  const end = Math.min(text.length, span.end + 400);
  const window = text.slice(start, end);
  const boundaries = [...window.matchAll(/\n\s*\n|[!?;]\s+|\.(?=\s+[А-ЯӘҒҚҢӨҰҮҺІA-Z])/gu)].filter((match) => {
    if (match[0] !== ".") return true;
    const preceding = /(\p{L}+)$/u.exec(window.slice(0, match.index))?.[1]?.toLowerCase();
    return !preceding || preceding.length > 2 && !["просп", "им", "корп", "стр"].includes(preceding);
  });
  const before = boundaries.filter((match) => start + match.index < span.start).at(-1);
  const after = boundaries.find((match) => start + match.index >= span.end);
  return { start: before ? start + before.index + before[0].length : start, end: after ? start + after.index : end };
}

function inSpan(span: Span, scope: Span): boolean { return span.start >= scope.start && span.end <= scope.end; }

interface AddressEvidence { exact: Span[]; conflicting: Span[] }
function addressEvidence(text: string, haystack: Token[], address: string | undefined): AddressEvidence {
  const empty: AddressEvidence = { exact: [], conflicting: [] };
  if (!address) return empty;
  const parts = tokens(address).filter((token) => !ADDRESS_WORDS[token.value] && !/^\p{L}$/u.test(token.value));
  const house = parts.findIndex((token) => /^\d+$/.test(token.value));
  if (house < 1) return empty;
  const street = parts[house - 1]!.value;
  const targetTail = address.slice(parts[house]!.start).normalize("NFKC").toLowerCase().replace(/[\s.,«»"']/g, "");
  const targetHouse = /^\d+(?:[а-яa-z])?(?:\/\d+(?:[а-яa-z])?)?/u.exec(targetTail)?.[0];
  if (!targetHouse) return empty;
  for (let index = 0; index < haystack.length; index += 1) {
    const start = haystack[index]!;
    if (start.value !== street) continue;
    let next = index + 1;
    while (next < haystack.length && next < index + 5 && (ADDRESS_WORDS[haystack[next]!.value] || /^\p{L}$/u.test(haystack[next]!.value))) next += 1;
    const number = haystack[next];
    if (!number || !/^\d+$/.test(number.value) || number.start - start.end > 50 || /[\n;!?]/.test(text.slice(start.end, number.start))) continue;
    const tail = text.slice(number.start, number.start + 24).normalize("NFKC").toLowerCase();
    const actual = /^\d+(?:[а-яa-z])?(?:\s*\/\s*\d+(?:[а-яa-z])?)?/u.exec(tail)?.[0];
    if (!actual) continue;
    const span = { start: start.start, end: number.start + actual.length };
    (actual.replace(/\s/g, "") === targetHouse ? empty.exact : empty.conflicting).push(span);
  }
  return empty;
}
function hasExactAddressPriorityEvidence(text: string, haystack: Token[], target: SourceTarget): boolean {
  const address = target.address;
  const exact = addressEvidence(text, haystack, address).exact;
  if (!address || !exact.length) return false;
  const parts = tokens(address);
  const house = parts.findIndex(token => /^\d+$/.test(token.value));
  if (house < 1) return false;
  let marker = -1;
  for (let index = 0; index < house; index += 1) if (STREET_WORDS[parts[index]!.value]) marker = index;
  let street = parts.slice(marker + 1, house).filter(token => !ADDRESS_WORDS[token.value] && !/^\p{L}$/u.test(token.value));
  if (marker < 0) {
    for (const alias of cityAliases(target.city)) {
      const city = tokens(alias).map(token => token.value);
      if (city.length > street.length || !city.every((value, index) => street[index]?.value === value)) continue;
      street = street.slice(city.length);
      break;
    }
    street = street.filter(token => !ADDRESS_WORDS[token.value] && !/^\p{L}$/u.test(token.value));
  }
  if (!street.length) return false;
  const streetSpans = allSpans(haystack, [street.map(token => token.value).join(" ")]);
  return exact.some(addressSpan => streetSpans.some(streetSpan => streetSpan.start <= addressSpan.start
    && streetSpan.end > addressSpan.start && streetSpan.end <= addressSpan.end));
}



/** Keep the distinctive name when an official card includes a residential descriptor. */
export function projectSearchName(value: string): string {
  return value.replace(/[«»"'“”„]/gu, " ").trim()
    .replace(/^(?:МЖК|ЖК|жилой\s+комплекс|многоквартирный\s+жилой\s+комплекс)(?=\s|$)\s*/iu, "")
    .replace(/\s+/gu, " ").trim();
}
export type MaterialPriorityHint = 'high' | 'normal';

/** A queue hint only: this evidence never establishes material ownership or project relevance. */
export function rankMaterialSemantics(record: { title?: string | null; text?: string | null }, target?: SourceTarget | null): MaterialPriorityHint {
  if (!target) return 'normal';
  const text = `${record.title ?? ''}\n${record.text ?? ''}`;
  const haystack = tokens(text);
  if (!haystack.length) return 'normal';
  const projectNames = [target.projectName, ...(target.projectAliases ?? [])]
    .filter((name): name is string => Boolean(name))
    .map(projectSearchName)
    .filter(name => tokens(name).length > 0);
  if (projectNames.some(name => allSpans(haystack, [name]).length > 0)) return 'high';
  const developerNames = [...(target.developerNames ?? []), ...(target.companies ?? []).flatMap(company => company.names)]
    .map(name => name.replace(/^\s*(?:ТОО|АО|ЖШС|LLP|LLC|JSC)(?=\s|[«"'])\s*/iu, ''))
    .filter(name => {
      const parts = tokens(name);
      return parts.length > 1 || (parts[0]?.value.length ?? 0) >= 3;
    });
  if (developerNames.some(name => allSpans(haystack, [name]).length > 0)) return 'high';
  if (hasExactAddressPriorityEvidence(text, haystack, target)) return 'high';
  return 'normal';
}


function publicationMentionType(text: string, mention: Span): "residential" | "other" | "unknown" {
  const before = text.slice(Math.max(0, mention.start - 100), mention.start);
  const name = text.slice(mention.start, mention.end);
  const after = text.slice(mention.end, mention.end + 100);
  const residential = /(?:^|[^\p{L}])(?:МЖК|ЖК|жил(?:ой|ого|ому|ом|ым)\s+комплекс[\p{L}]*|тұрғын\s+үй\s+кешен[\p{L}]*|residential\s+complex)\s*[«"'“„]*\s*$/iu.test(before)
    || /^(?:МЖК|ЖК|жил(?:ой|ого|ому|ом|ым)\s+комплекс[\p{L}]*)(?!\p{L})/iu.test(name)
    || /^[»"'”“]*\s*(?:(?:в|in)\s+[\p{L}-]+(?:\s+[\p{L}-]+)?\s*)?[-—–,:]?\s*(?:(?:это|is(?:\s+a)?)\s+)?(?:МЖК|ЖК|жил(?:ой|ого|ому|ом|ым)\s+комплекс[\p{L}]*|(?:mixed[-\s]use\s+)?residential\s+(?:complex|project))(?!\p{L})/iu.test(after);
  if (residential) return "residential";
  // Classify the named object, not the article's overall topic: hotels can also discuss a real ЖК.
  const other = /(?:^|[^\p{L}])(?:(?:эко[-\s]?)?отел[\p{L}]*|гостиниц[\p{L}]*|(?:гостиничн|курортн|туристическ)[\p{L}]*\s+комплекс[\p{L}]*|гор[аыуе]|вершин[\p{L}]*|ТОО|АО|ЖШС|LLP|LLC|JSC|hotel|mountain)\s*[«"'“„]*\s*$/iu.test(before)
    || /^[»"'”“]*\s*[-—–,:]\s*(?:это\s+)?(?:(?:эко[-\s]?)?отел[\p{L}]*|гостиниц[\p{L}]*|гора|вершин[\p{L}]*|hotel|mountain)(?!\p{L})/iu.test(after);
  return other ? "other" : "unknown";
}

function publicationHousingLists(text: string, cities: string[]): { heading: Span; row: Span; matchingCity: boolean }[] {
  const rows: { heading: Span; row: Span; matchingCity: boolean }[] = [];
  let cityKeys: Set<string> | undefined;
  let heading: { span: Span; matchingCity: boolean } | undefined;
  for (const block of text.matchAll(/[^\n]+/gu)) {
    const value = block[0].trim();
    if (!value) continue;
    const locality = /^(?:долевое|жилищное)\s+строительство\s+в\s+(.{2,80}?)\s*[.:]?$/iu.exec(value);
    if (locality) {
      cityKeys ??= new Set(cities.map(city => tokens(city).map(token => token.value).join(" ")));
      heading = { span: { start: block.index, end: block.index + block[0].length },
        matchingCity: cityKeys.has(tokens(locality[1]!).map(token => token.value).join(" ")) };
      continue;
    }
    // Only consecutive housing-register rows inherit locality; a new section or ordinary prose ends it.
    if (!heading || !/^(?:[-–—•*]\s*)?(?:(?:ТОО|АО|ЖШС|LLP|LLC|JSC)(?!\p{L})|застройщик(?!\p{L}))/iu.test(value) ||
      !/(?:^|[^\p{L}])(?:МЖК|ЖК)(?!\p{L})/iu.test(value)) { heading = undefined; continue; }
    rows.push({ heading: heading.span, row: { start: block.index, end: block.index + block[0].length }, matchingCity: heading.matchingCity });
  }
  return rows;
}

/** Complete address-only rows are independent locations, not competing descriptions of one house. */
function addressListRow(text: string, scope: Span, mention: Span, haystack: Token[], addresses: AddressEvidence, cities: Span[]): Span {
  let selected: Span | undefined;
  let count = 0;
  for (const block of text.slice(scope.start, scope.end).matchAll(/[^\n]+/gu)) {
    const row = { start: scope.start + block.index, end: scope.start + block.index + block[0].length };
    const locations = [...addresses.exact, ...addresses.conflicting].filter(span => inSpan(span, row));
    const localCities = cities.filter(span => inSpan(span, row));
    if (locations.length !== 1 || !localCities.length || haystack.some(token => inSpan(token, row)
      && !ADDRESS_WORDS[token.value] && !/^\p{L}$/u.test(token.value)
      && !inSpan(token, locations[0]!) && !localCities.some(city => inSpan(token, city)))) return scope;
    count += 1;
    if (inSpan(mention, row)) selected = row;
  }
  return count > 1 && selected ? selected : scope;
}

/** Conservative row/article matching. Exact company identity is not evidence of a particular project. */
export function matchSourceTarget(text: string, input: SourceTarget, sourceUrl: string, context: "record" | "publication" = "record"): SourceIdentityMatch {
  const target = parseTarget(input);
  const evidence: Provenance[] = [];
  const add = (span: Span) => {
    const locator = `text:offset:${span.start}-${span.end}`;
    if (!evidence.some((entry) => entry.locator === locator)) evidence.push({ sourceUrl, locator, quote: text.slice(span.start, span.end) });
  };
  const result = (status: SourceIdentityMatch["status"], reasons: string[], subject: SourceIdentityMatch["subject"] = null): SourceIdentityMatch => ({ status, subject, method: "programmatic", evidence, reasons });
  if (!target) return result("ambiguous", ["Source target has no valid runtime shape."]);
  const haystack = tokens(text);
  const names = [...new Set([target.projectName, ...(target.projectAliases ?? [])]
    .filter((name): name is string => Boolean(name)).flatMap((name) => [name, projectSearchName(name)]).filter(Boolean))];
  const projectMentions = projectNameSpans(text, haystack, names);
  const cities = cityAliases(target.city);
  const targetCities = citySpans(text, haystack, cities);
  const otherCities = target.city ? CITY_GROUPS.filter((group) => !group.some((name) => cities.includes(name))).flatMap((group) => citySpans(text, haystack, group)) : [];
  const housingLists = context === "publication" && target.city && projectMentions.length ? publicationHousingLists(text, cities) : [];
  const addresses = addressEvidence(text, haystack, target.address);
  const developerNames = [...(target.developerNames ?? []), ...(!target.projectId && !target.projectName ? (target.companies ?? []).flatMap((company) => company.names) : [])]
    .map((name) => name.replace(/^\s*(?:ТОО|АО|ЖШС|LLP|LLC|JSC)(?=\s|[«"'])\s*/iu, ""));
  const bins = [...new Set([...(target.bins ?? []), ...(target.companies ?? []).flatMap((company) => company.bins)])];
  const binMentions = [...text.matchAll(/(?<!\d)\d{12}(?!\d)/g)];
  const matchingBins = binMentions.filter((match) => bins.includes(match[0]));
  const companyNames = allSpans(haystack, [...new Set([...developerNames, ...(target.companies ?? []).flatMap(company => company.names)]
    .map(name => name.replace(/^\s*(?:ТОО|АО|ЖШС|LLP|LLC|JSC)(?=\s|[«"'])\s*/iu, "")))]);
  let supported = false;
  let conflicting = false;
  const otherObjectScopes: Span[] = [];
  let projectCandidate = false;
  for (const mention of [...projectMentions, ...addresses.exact]) {
    const paragraph = localSpan(text, mention);
    const scope = context === "publication" && addresses.conflicting.length && addresses.exact.includes(mention)
      ? addressListRow(text, paragraph, mention, haystack, addresses, targetCities) : paragraph;
    const local = text.slice(scope.start, scope.end);
    const projectMention = projectMentions.some((span) => inSpan(span, scope));
    const objectType = context === "publication" ? publicationMentionType(text, mention) : "unknown";
    if (objectType === "other") {
      otherObjectScopes.push(scope); continue;
    }
    projectCandidate = true;
    const matchingCity = targetCities.some((span) => inSpan(span, scope));
    const housingList = objectType === "residential" ? housingLists.find(list => inSpan(mention, list.row)) : undefined;
    const unnamedLocations = [...local.matchAll(/(?:^|[^\p{L}])(?:в|В|из|Из|городе|города|селе|села|пос[её]лке|пос[её]лка|г\.)\s+([\p{Lu}][\p{L}]{2,}(?:-[\p{Lu}][\p{L}]+)*)/gu)]
      .filter((match) => !["ТОО", "ЖК", "МЖК", "КЖК", "ВКО", "РК"].includes(match[1]!) && !cities.some((city) => phrases(tokens(match[1]!), city).length) && !names.some((name) => phrases(tokens(name), match[1]!).length));
    const differentCity = otherCities.some((span) => inSpan(span, scope)) || Boolean(target.city && unnamedLocations.length) ||
      Boolean(housingList && !housingList.matchingCity && !matchingCity);
    const exactAddress = addresses.exact.some((span) => inSpan(span, scope));
    const differentAddress = addresses.conflicting.some((span) => inSpan(span, scope));
    const declaredDeveloper = /(?:застройщик(?:ом|а)?|девелопер(?:ом|а)?|developer)(?!\p{L})\s*(?::|[-—]|является|выступает)?\s*((?:(?:ТОО|АО|ЖШС|LLP|LLC)\s*)?[«"„][^»"“\n]+[»"“]|[^.;\n,]{3,100})/iu.exec(local);
    // A name cut by the context window is incomplete evidence, not a different company.
    if (declaredDeveloper && scope.end < text.length && declaredDeveloper.index + declaredDeveloper[0].length === local.length
      && !/[»"“]$/u.test(declaredDeveloper[1]!) && !/[\n.;,]/u.test(text[scope.end]!)) {
      add(scope); continue;
    }
    const differentDeveloper = Boolean(declaredDeveloper && developerNames.length && !developerNames.some((name) => phrases(tokens(declaredDeveloper[1]!), name).length));
    const declaredBins = [...local.matchAll(/(?:БИН|BIN)\s*[:№-]?\s*(\d{12})(?!\d)/giu)];
    const differentBin = Boolean(bins.length && declaredBins.length && !declaredBins.some((match) => bins.includes(match[1]!)));
    // Local corroboration needs no repetitive ЖК label; a housing-list heading scopes only its actual consecutive rows.
    const scopedCity = matchingCity || housingList?.matchingCity || context === "record" && targetCities.length > 0 && otherCities.length === 0;
    const specificProject = exactAddress && scopedCity || projectMention && (scopedCity || exactAddress);
    if (differentAddress || differentDeveloper || differentBin || differentCity && !matchingCity) {
      conflicting = true; add(scope); continue;
    }
    // Multiple local cities or an unscoped developer name cannot disambiguate a generic ЖК name.
    if (specificProject && !differentCity && target.projectId) {
      supported = true; add(scope);
      if (!matchingCity && scopedCity) {
        if (housingList?.matchingCity) add(housingList.heading);
        else targetCities.forEach(add);
      }
    }
    else add(mention);
  }
  if (supported && !conflicting) return result("matched", ["Project name or exact street/house is corroborated by source city/address context without conflicting local identity."], { type: "project", id: target.projectId! });
  if (supported && conflicting) return result("ambiguous", ["The material contains competing same-name project contexts; no single project binding is safe."]);
  if (matchingBins.length) {
    matchingBins.forEach((match) => add({ start: match.index, end: match.index + match[0].length }));
    const companyIds = [...new Set((target.companies ?? []).filter((company) => matchingBins.some((match) => company.bins.includes(match[0]))).map((company) => company.id))];
    if (companyIds.length === 1) return result("matched", ["Exact 12-digit source BIN maps to the target's internal company ID, not its project."], { type: "company", id: companyIds[0]! });
    if (companyIds.length > 1) return result("ambiguous", ["Several target companies occur in this material; no single company subject can represent it."]);
    if (target.companyId && target.bins?.length === 1) return result("matched", ["Exact 12-digit target BIN identifies the company, not a project."], { type: "company", id: target.companyId });
    return result("ambiguous", ["A target BIN occurs, but its internal company ID is not uniquely mapped; a project cannot be inferred from its developer alone."]);
  }
  companyNames.forEach(add);
  otherObjectScopes.forEach(add);
  if (conflicting) return result("unrelated", ["Same-name project has conflicting city, address, developer or BIN in its own source context."]);
  if (otherObjectScopes.length && !projectCandidate && !companyNames.length) return result("unrelated", ["The same name identifies a non-residential object or company, not the target residential project."]);
  if (projectMentions.length || addresses.exact.length || companyNames.length) return result("ambiguous", ["Name/address candidate lacks enough source-side identifiers to establish the target project or legal entity."]);
  if (!names.length && !target.address && !bins.length && !developerNames.length) return result("ambiguous", ["Target contains no searchable identity identifiers."]);
  return result("unrelated", ["No target project name, exact street/house, company name or BIN occurs in the supplied source text."]);
}
