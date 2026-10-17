import { normalizeText } from "./hash.js";
import type { ExtractedPage, Provenance, SourceDate, SourceParticipant } from "./types.js";

const MONTHS: Record<string, number> = {
  января: 1, январь: 1, ақпан: 2, ақпанда: 2, қаңтар: 1, қаңтарда: 1,
  февраля: 2, февраль: 2, марта: 3, март: 3, наурыз: 3, наурызда: 3,
  апреля: 4, апрель: 4, сәуір: 4, сәуірде: 4, мая: 5, май: 5, мамыр: 5, мамырда: 5,
  июня: 6, июнь: 6, маусым: 6, маусымда: 6, июля: 7, июль: 7, шілде: 7, шілдеде: 7,
  августа: 8, август: 8, тамыз: 8, тамызда: 8, сентября: 9, сентябрь: 9, қыркүйек: 9, қыркүйекте: 9,
  октября: 10, октябрь: 10, қазан: 10, қазанда: 10, ноября: 11, ноябрь: 11, қараша: 11, қарашада: 11,
  декабря: 12, декабрь: 12, желтоқсан: 12, желтоқсанда: 12,
};

export function parseSourceDate(value: string): { value: string; precision: SourceDate["precision"]; timeZone: string | null } | null {
  const text = value.normalize("NFC").trim();
  const instant = text.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/i);
  if (instant && parseSourceDate(text.slice(0, 10)) && Number.isFinite(Date.parse(text))) return { value: new Date(text).toISOString(), precision: "instant", timeZone: instant[1]!.toUpperCase() === "Z" ? "UTC" : instant[1]! };
  let year: number; let month: number; let day: number;
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const numeric = text.match(/^(\d{1,2})\s*[.\/]\s*(\d{1,2})\s*[.\/]\s*(\d{4})\s*(?:г\.?|ж\.?)?$/i);
  const written = text.toLowerCase().match(/^(\d{1,2})\s+([а-яәғқңөұүһіё]+)\s+(\d{4})(?:\s*(?:года|г\.?|жылғы|жыл|ж\.))?$/u);
  const kazakh = text.toLowerCase().match(/^(\d{4})\s*(?:жылғы|жылдың|ж\.)?\s*(\d{1,2})\s+([а-яәғқңөұүһіё]+)$/u);
  if (iso) { year = Number(iso[1]); month = Number(iso[2]); day = Number(iso[3]); }
  else if (numeric) { year = Number(numeric[3]); month = Number(numeric[2]); day = Number(numeric[1]); }
  else if (written && MONTHS[written[2]!]) { year = Number(written[3]); month = MONTHS[written[2]!]!; day = Number(written[1]); }
  else if (kazakh && MONTHS[kazakh[3]!]) { year = Number(kazakh[1]); month = MONTHS[kazakh[3]!]!; day = Number(kazakh[2]); }
  else {
    const monthOnly = text.match(/^(\d{4})-(\d{2})$/);
    const writtenMonth = text.toLowerCase().match(/^([а-яәғқңөұүһіё]+)\s+(\d{4})$/u);
    const monthValue = monthOnly ? Number(monthOnly[2]) : writtenMonth ? MONTHS[writtenMonth[1]!] : undefined;
    const monthYear = monthOnly?.[1] ?? writtenMonth?.[2];
    if (monthValue && monthValue <= 12 && monthYear && Number(monthYear) > 0) return { value: `${monthYear}-${String(monthValue).padStart(2, "0")}`, precision: "month", timeZone: null };
    const quarters: Record<string, number> = { I: 1, II: 2, III: 3, IV: 4, "1": 1, "2": 2, "3": 3, "4": 4 };
    const quarter = text.toUpperCase().match(/\b(IV|III|II|I|[1-4])\s*(?:(?:КВАРТАЛ|ТОҚСАН)[А-ЯІҢЫ]*|КВ\.?)\s*(\d{4})(?!\d)/u);
    if (quarter) return { value: `${quarter[2]}-Q${quarters[quarter[1]!]}`, precision: "quarter", timeZone: null };
    const yearOnly = text.match(/^(\d{4})(?:\s*(?:г\.?|год|жыл))?$/i);
    if (yearOnly && Number(yearOnly[1]) > 0) return { value: yearOnly[1]!, precision: "year", timeZone: null };
    return null;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (year < 1 || year > 9999 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return { value: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`, precision: "day", timeZone: null };
}

export interface BuildingFact {
  kind: "floors" | "apartments" | "area";
  value: number;
  unit: "floor" | "apartment" | "m2";
  provenance: Provenance;
}

const BUILDING_FACTS = [
  { kind: "floors", unit: "floor", maximum: 200, pattern: /(?:этажность|қабаттылық)\s*[:–-]?\s*(\d{1,3})(?!\d)|(?<!\d)(\d{1,3})\s*[-–]?\s*(?:этаж(?:ей|а|ный|ное|ных)?|қабат(?:ты)?)(?!\p{L})/giu },
  { kind: "apartments", unit: "apartment", maximum: 100_000, pattern: /(?<!\d)(\d{1,6})\s*(?:квартир(?:а|ы)?|пәтер)(?!\p{L})/giu },
  { kind: "area", unit: "m2", maximum: 10_000_000, pattern: /(?:общая\s+площадь|площадь(?:\s+квартиры)?|ауданы)\s*[:–-]?\s*(\d{1,7}(?:[.,]\d{1,2})?)\s*(?:м[²2]|кв\.?\s*м)(?!\p{L})/giu },
] as const;

export function extractBuildingFacts(input: { text: string; sourceUrl?: string }): BuildingFact[] {
  const sourceUrl = input.sourceUrl ?? "urn:import:unknown";
  const facts: BuildingFact[] = [];
  for (const rule of BUILDING_FACTS) for (const match of input.text.matchAll(rule.pattern)) {
    const value = Number((match[1] ?? match[2])!.replace(",", "."));
    if (value <= 0 || value > rule.maximum) continue;
    facts.push({ kind: rule.kind, value, unit: rule.unit,
      provenance: { sourceUrl, locator: `text:offset:${match.index}-${match.index + match[0].length}`, quote: match[0] } });
    if (facts.length === 100) return facts;
  }
  return facts;
}

export interface StructuredFactsInput { text: string; sourceUrl?: string; pages?: ExtractedPage[] }
export interface StructuredFacts { dates: SourceDate[]; participants: SourceParticipant[] }

/** Bare legal names end at signalled source clauses, never at a project or address copied into the name. */
function companyMentions(line: string): { name: string; index: number; end: number }[] {
  const markers = [...line.matchAll(/(?<![\p{L}\d])(?:Товарищество\s+с\s+ограниченной\s+ответственностью|Жауапкершілігі\s+шектеулі\s+серіктестік(?:тігі)?|Акционерное\s+общество|ТОО|ЖШС|НАО|АО|АҚ|LLP|JSC)(?![\p{L}\d])\s*(?=[«"“„\p{L}\d])/giu)];
  const companies: { name: string; index: number; end: number }[] = [];
  let previousEnd = 0;
  for (const [index, marker] of markers.entries()) {
    if (marker.index < previousEnd) continue;
    const start = marker.index + marker[0].length;
    const quoted = /^[«"“„][^»"”\n]{2,180}[»"”]/u.exec(line.slice(start));
    let value = quoted?.[0];
    if (!value) {
      const tail = line.slice(start, markers[index + 1]?.index);
      const bare = /^[\p{L}\d][\p{L}\d .&()'’–-]{0,160}/u.exec(tail)?.[0];
      if (!bare) continue;
      const boundary = /[.;:!?]|\s+(?:(?:БИН|BIN|БСН)(?!\p{L})|(?:по|для|в|о)\s+(?:М?ЖК|жил(?:ой|ого|ом)\s+комплекс[ае]?)(?!\p{L})|(?:по\s+)?адрес[уе]?(?!\p{L})|(?:ул(?:ица|ице)?|проспект|просп|переулок|дом|строение|көшесі|даңғылы)(?!\p{L})|(?:является|выступает|осуществляет|расположен[\p{L}]*|строит|сообщает|привлечен[\p{L}]*|привлечён[\p{L}]*)(?!\p{L})|(?:застройщик|девелопер|генподрядчик|заказчик|уполномоченная\s+компания)(?!\p{L}))/iu.exec(bare);
      value = (boundary ? bare.slice(0, boundary.index) : bare).trim().replace(/[.&–-]+$/u, "").trim();
      if (!value) continue;
    }
    const raw = `${marker[0]}${value}`;
    companies.push({ name: normalizeText(raw), index: marker.index, end: marker.index + raw.length });
    previousEnd = marker.index + raw.length;
  }
  return companies;
}

export function extractStructuredFacts(input: StructuredFactsInput): StructuredFacts {
  const sourceUrl = input.sourceUrl ?? "urn:import:unknown";
  const pages = input.pages?.length ? input.pages : [{ number: 1, text: input.text, fragments: [] }];
  const dates: SourceDate[] = [];
  const participants: SourceParticipant[] = [];
  const seenParticipants = new Set<string>();
  for (const page of pages) {
    const text = page.text;
    const matches = [...text.matchAll(/(?<!\d)(?:\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?|\d{1,2}\s*[.\/]\s*\d{1,2}\s*[.\/]\s*\d{4}|\d{1,2}\s+[а-яәғқңөұүһіё]+\s+\d{4}|\d{4}\s*(?:жылғы|жылдың)\s*\d{1,2}\s+[а-яәғқңөұүһіё]+|(?<![\p{L}\d])(?:IV|III|II|I|[1-4])\s*(?:квартал|тоқсан|кв\.?)\s*\d{4})(?!\d)/giu)];
    for (const match of matches) {
      const parsed = parseSourceDate(match[0]);
      if (!parsed) continue;
      const start = match.index!;
      const prefix = text.slice(Math.max(0, start - 90), start);
      const lines = prefix.split(/[\n;]+/);
      let context = lines.at(-1) ?? "";
      // Readers can put an inline <time> on its own line. Inherit only an adjacent
      // standalone date label, never another project's prose or a masked span.
      if (!context.trim() && /(?:^|\n)[ \t]*(?:(?:плановый\s+)?ввод(?:\s+в\s+эксплуатацию)?|(?:срок|дата)\s+(?:сдачи|ввода|завершения)|сдача|завершение)[ \t]*:?[ \t]*\n[ \t]*$/iu.test(prefix)) {
        context = lines.at(-2) ?? "";
      }
      const kind = /по состоянию|жағдай бойынша/i.test(context) ? "as_of" : /ввод|завершени|сдач|пайдалануға/i.test(context) ? "planned_completion" :
        /выдач|берілген/i.test(context) ? "issued_at" : /подписан|қол қой/i.test(context) ? "signed_at" : /опублик|жариялан/i.test(context) ? "published_at" : "mentioned_at";
      const fragment = page.fragments.find((part) => part.start <= start && part.end >= start);
      const provenance: Provenance = { sourceUrl, locator: fragment?.locator ?? `page:${page.number}:text:${start}-${start + match[0].length}`,
        quote: match[0], page: page.number, ...(fragment?.bounds ? { bounds: fragment.bounds } : {}) };
      dates.push({ ...parsed, kind, provenance });
    }
    const lines = text.split(/\n/);
    let offset = 0;
    for (const line of lines) {
      const bins = [...line.matchAll(/(?:БИН|BIN|БСН)\s*[:№-]?\s*(\d{12})(?!\d)/giu)];
      const companies = companyMentions(line);
      let previousCompanyEnd = 0;
      for (const company of companies) {
        const name = company.name;
        const bin = companies.length === 1 && bins.length === 1 ? bins[0]![1]! : null;
        const before = line.slice(previousCompanyEnd, company.index);
        previousCompanyEnd = company.end;
        const label = /(?<!\p{L})(истец|талап\s+қоюшы|ответчик|жауапкер|третье\s+лицо|үшінші\s+тұлға|уполномоченная\s+компания|уәкілетті\s+компания|застройщик(?:ом|а)?|девелопер(?:ом|а)?|developer|құрылыс\s+салушы|генподрядчик|генеральный\s+подрядчик|бас\s+мердігер|заказчик|тапсырыс\s+беруші)\s*(?:(?:проекта|комплекса)\s*)?(?::|[-—–]|является|выступает)?\s*$/iu.exec(before);
        const roleText = label?.[1]?.toLowerCase() ?? "";
        const negated = label && /(?:^|[^\p{L}])не\s+(?:является\s+)?$/iu.test(before.slice(0, label.index));
        const role = negated ? "mentioned" : /истец|талап/.test(roleText) ? "plaintiff" : /ответчик|жауапкер/.test(roleText) ? "defendant" : /третье|үшінші/.test(roleText) ? "third_party" :
          /уполномоч|уәкілетті/.test(roleText) ? "authorized_company" : /застройщик|девелопер|developer|құрылыс/.test(roleText) ? "developer" : /подряд|мердігер/.test(roleText) ? "general_contractor" : /заказчик|тапсырыс/.test(roleText) ? "customer" : "mentioned";
        const key = `${name}|${bin}|${role}`;
        if (seenParticipants.has(key)) continue;
        seenParticipants.add(key);
        participants.push({ name, bin, role, provenance: { sourceUrl, page: page.number, locator: `page:${page.number}:text:${offset + company.index!}`, quote: line.trim() } });
      }
      for (const binMatch of companies.length ? [] : bins) {
        const bin = binMatch[1]!;
        if (seenParticipants.has(`bin:${bin}`)) continue;
        seenParticipants.add(`bin:${bin}`);
        participants.push({ name: null, bin, role: "mentioned", provenance: { sourceUrl, page: page.number, locator: `page:${page.number}:text:${offset + binMatch.index!}`, quote: binMatch[0] } });
      }
      offset += line.length + 1;
    }
  }
  return { dates, participants };
}
