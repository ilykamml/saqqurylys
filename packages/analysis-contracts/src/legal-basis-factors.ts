import { RISK_CRITERIA } from "./scoring.js";
import type { AnalysisScope, EvidenceCitation, EvidenceFragment, SourceVersionInput, VerifiedRiskFact } from "./types.js";

export type LegalRoute = "khc_guarantee" | "mio_bank_participation" | "mio_after_frame";
export type LegalBasisCapture = {
  sourceId: string;
  version: SourceVersionInput;
  extractionVersion: string;
  fragments: readonly EvidenceFragment[];
  metadata: Readonly<Record<string, unknown>>;
};
export type LegalBasisTarget = {
  name: string;
  aliases: readonly string[];
  city: string;
  address: string | null;
  parts: readonly { id: string; name: string }[];
};
type Input = { bindingVerified: boolean; scope: AnalysisScope; assessmentAt: string; target: LegalBasisTarget; captures: readonly LegalBasisCapture[] };
type Observation = {
  routes: readonly LegalRoute[];
  state: "absent" | "present" | "unresolved" | "revoked";
  from: string;
  through: string | null;
  scope: AnalysisScope;
  evidence: EvidenceCitation[];
  documentNumber?: string;
};
type TextUnit = { text: string; start: number; end: number };
const ROUTES: readonly LegalRoute[] = ["khc_guarantee", "mio_bank_participation", "mio_after_frame"];
const MIO_ROUTES: readonly LegalRoute[] = ["mio_bank_participation", "mio_after_frame"];
const DATE = "(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\.\\d{1,2}\\.\\d{4})";
const EQUITY = /привлечени[еяю]\s+(?:денег|денежных\s+средств|средств)\s+дольщик/iu;
const GUARANTOR = /КЖК|Казахстанск[\p{L}\s]{0,35}жилищн[\p{L}\s]{0,20}компани|Един[\p{L}\s]{0,20}оператор/iu;
const PART = /(?:^|[^\p{L}])(?:(?:очеред[ьи]|блок[аи]?|пятн[оа]|поз(?:иция)?\.?|кезек)\s*(?:№\s*)?[\p{L}\p{N}]+|(?:дом[а]?|корпус[а]?)\s*(?:№\s*)?\d+|\d+\s*(?:-я\s*)?очередь)/iu;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function normalized(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ru").replace(/ё/gu, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function day(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))?$/u.exec(value.trim());
  const local = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/u.exec(value.trim());
  const result = iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : local ? `${local[3]}-${local[2]!.padStart(2, "0")}-${local[1]!.padStart(2, "0")}` : null;
  if (!result) return null;
  const parsed = new Date(`${result}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === result ? result : null;
}
function namedTarget(text: string, target: LegalBasisTarget): boolean {
  const haystack = ` ${normalized(text)} `;
  return [target.name, ...target.aliases].some(name => {
    const needle = normalized(name).replace(/^(?:м?жк|жилой комплекс)\s+/u, "");
    return needle.length > 1 && haystack.includes(` ${needle} `);
  });
}
function cityName(value: string): string {
  const name = normalized(value).replace(/^(?:г|город)\s+/u, "").replace(/\s+(?:г|қ|c)$/u, "");
  return /^(?:усть каменогорск|оскемен|өскемен|oskemen|ust kamenogorsk)$/u.test(name) ? "oskemen" : name;
}
function cityInText(text: string, city: string): boolean {
  if (cityName(city) === "oskemen") return /Усть[\s-]*Каменогорск|Өскемен|Оскемен|Oskemen|Ust[\s-]*Kamenogorsk/iu.test(text);
  return ` ${normalized(text)} `.includes(` ${cityName(city)} `);
}
function overlapping(a: AnalysisScope, b: AnalysisScope): boolean {
  return a.projectId === b.projectId && (!a.partIds.length || !b.partIds.length || a.partIds.some(id => b.partIds.includes(id)));
}
function covering(a: AnalysisScope, b: AnalysisScope): boolean {
  return a.projectId === b.projectId && (!a.partIds.length || b.partIds.length > 0 && b.partIds.every(id => a.partIds.includes(id)));
}
function citation(fragment: EvidenceFragment, start: number, end: number): EvidenceCitation {
  return { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: fragment.text.slice(start, end), start, end };
}
function literal(capture: LegalBasisCapture, value: string): EvidenceCitation | null {
  if (!value.trim()) return null;
  for (const fragment of capture.fragments) {
    const start = fragment.text.indexOf(value);
    if (start >= 0) return citation(fragment, start, start + value.length);
  }
  return null;
}
function field(capture: LegalBasisCapture, key: string): { value: string; evidence: EvidenceCitation } | null {
  for (const fragment of capture.fragments) {
    for (const match of fragment.text.matchAll(/[^\n]+/gu)) {
      if (!match[0].startsWith(`${key}: `)) continue;
      return { value: match[0].slice(key.length + 2), evidence: citation(fragment, match.index!, match.index! + match[0].length) };
    }
  }
  return null;
}
function supported(capture: LegalBasisCapture): boolean {
  if (!capture.version.sourceUrl) return false;
  let url: URL;
  try { url = new URL(capture.version.sourceUrl); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443") return false;
  if (capture.sourceId === "homeportal-detail" || capture.sourceId === "homeportal-search") {
    return url.hostname === "api.homeportal.kz" && /^\/api\/v1\/objects-detail\/\d+\/?$/u.test(url.pathname) ||
      ["homeportal.kz", "www.homeportal.kz"].includes(url.hostname) && /^\/(?:ru\/|kk\/)?projects\/\d+\/?$/u.test(url.pathname);
  }
  if (capture.sourceId === "khc-guarantee-register") return ["khc.kz", "www.khc.kz"].includes(url.hostname) && /^\/upload\/.+\.pdf$/iu.test(url.pathname);
  return capture.sourceId === "gov-publications" && ["www.gov.kz", "gov.kz"].includes(url.hostname) &&
    /^(?:\/(?:memleket\/entities|org)\/[a-z0-9-]+\/press\/news\/details\/\d+\/?|\/uploads\/.+\.(?:pdf|docx?))$/iu.test(url.pathname);
}
function admissible(capture: LegalBasisCapture, scope: AnalysisScope): boolean {
  return supported(capture) && capture.version.identityStatus === "verified" && capture.version.scope.projectId === scope.projectId &&
    capture.version.subjects.some(subject => subject.type === "project" && subject.id === scope.projectId) &&
    ["ready", "partial"].includes(capture.version.extractionStatus) && capture.fragments.length > 0 &&
    capture.fragments.every(fragment => fragment.materialId === capture.version.materialId && fragment.sourceVersionId === capture.version.id &&
      fragment.extractionVersion === capture.extractionVersion && !!fragment.text.trim() &&
      (capture.metadata.publicFactsPermitted === true || fragment.origin === "article_quotation" && !!fragment.attribution &&
        fragment.attribution.sourceUrl === capture.version.sourceUrl));
}
function statementScope(text: string, capture: LegalBasisCapture, target: LegalBasisTarget): AnalysisScope | null {
  const scope = capture.version.scope;
  if (!PART.test(text)) return scope;
  const textKey = ` ${normalized(text)} `;
  const ids = target.parts.filter(part => {
    const name = normalized(part.name);
    if (name.length > 1 && textKey.includes(` ${name} `)) return true;
    const queue = /(?:очеред[ьи]|кезек)\s*(\d+)|(\d+)\s*(?:я\s*)?очередь/u.exec(name);
    const number = queue?.[1] ?? queue?.[2];
    return !!number && new RegExp(`(?:очеред[ьи]|кезек)\\s*${number}(?!\\d)|(?:^|\\s)${number}\\s*(?:я\\s*)?очередь`, "u").test(normalized(text));
  }).map(part => part.id);
  // Confirmed per-source part binding already resolves a label; do not demand a second identity workflow.
  if (!ids.length) return scope.partIds.length ? scope : null;
  if (scope.partIds.length && ids.some(id => !scope.partIds.includes(id))) return null;
  return { ...scope, partIds: ids };
}
function findingPeriod(text: string, capture: LegalBasisCapture): { from: string; through: string } | null {
  const range = new RegExp(`(?:в период\\s+)?с\\s+(${DATE})\\s+(?:по|до)\\s+(${DATE})`, "iu").exec(text);
  if (range) {
    const from = day(range[1]), through = day(range[2]);
    return from && through && from <= through ? { from, through } : null;
  }
  const asOf = new RegExp(`(?:по состоянию на|на дату|на)\\s+(${DATE})`, "iu").exec(text);
  if (asOf) {
    const value = day(asOf[1]);
    return value ? { from: value, through: value } : null;
  }
  const presentAtPublication = /(?:в настоящее время|на сегодняшний день|сейчас|размещается[^.!?]{0,180}без\s+разрешени[яй])/iu.test(text);
  const event = day(capture.version.eventAt);
  if (event && !presentAtPublication) return { from: event, through: event };
  // A publication day dates an explicitly present-tense finding, never earlier enforcement or a recent refetch.
  if (/(?:в прошлом|прошлого года|в текущем году|в \d{4} году|привлечен[\p{L}]* к|были|ранее|выявлено в)/iu.test(text) && !presentAtPublication) return null;
  const published = day(capture.version.publishedAt);
  return published ? { from: published, through: published } : null;
}
function routePropositions(text: string): { absent: LegalRoute[]; present: LegalRoute[] } {
  const absent: LegalRoute[] = [], present: LegalRoute[] = [];
  const sharedPostfixAbsence = /(?:гаранти[^.!?;]{0,100}\sи\sразрешени|разрешени[^.!?;]{0,100}\sи\sгаранти)[^.!?;]{0,160}отсутствуют/iu.test(text) &&
    !/(?:имеется|имеются|получена|выдана|получено|выдано|действует)/iu.test(text);
  let clauses = text.split(/;\s*|\s+(?:но|однако|при этом)\s+|\s+и\s+(?=(?:не\s+)?(?:име[\p{L}]*|получ[\p{L}]*|выда[\p{L}]*|действу[\p{L}]*|нет|отсутству[\p{L}]*)\s)|,\s*(?=(?:разрешение|гарантия)\s)/iu);
  if (!sharedPostfixAbsence) clauses = clauses.flatMap(clause => clause.split(/\s+и\s+(?=(?:разрешени[\p{L}]*|гаранти[\p{L}]*)[^.!?;]{0,160}(?:отсутству[\p{L}]*|имеется|имеются|получено|выдано|получена|выдана|действует|нет)(?:\s|$|[.!?,]))/iu));
  if (clauses.length > 1) {
    const parsed = clauses.map(clause => routePropositions(clause));
    return { absent: parsed.flatMap(clause => clause.absent), present: parsed.flatMap(clause => clause.present) };
  }
  if (/нет\s+(?:сведений|данных|информации)|не\s+(?:найден|установлен|подтвержден|предоставлен)|отсутству[\p{L}]*\s+(?:сведения|данные|информация)/iu.test(text)) return { absent, present };
  if (/(?:необходимо|необходимость|долж(?:ен|ны)|следует|рекоменду|провер(?:ить|ять)|при наличии|согласно закон|способами|запрещается|не допускается)/iu.test(text)) return { absent, present };
  const negation = /(?:без\s+|нет\s+|отсутству[\p{L}]*\s+|не\s+(?:име[\p{L}]*|получ[\p{L}]*|выда[\p{L}]*)\s+)(?:[^.!?;]{0,90})/iu;
  const deniedGuarantee = GUARANTOR.test(text) && /гаранти[\p{L}]*/iu.test(text) &&
    (/(?:без|нет|отсутству[\p{L}]*|не\s+(?:име[\p{L}]*|получ[\p{L}]*|выда[\p{L}]*))[^.!?;]{0,90}гаранти/iu.test(text) ||
      /гаранти(?:(?!разрешени)[^.!?;]){0,100}(?:отсутству[\p{L}]*|нет|не\s+(?:выда[\p{L}]*|получ[\p{L}]*|имеется))/iu.test(text) || sharedPostfixAbsence);
  if (deniedGuarantee) absent.push("khc_guarantee");
  else if (GUARANTOR.test(text) && /(?:име[\p{L}]*|получ[\p{L}]*|выдан[\p{L}]*|действу[\p{L}]*)[^.!?;]{0,90}гаранти|гаранти[^.!?;]{0,100}(?:имеется|выдана|получена|действует)/iu.test(text) && !negation.test(text)) present.push("khc_guarantee");
  if (EQUITY.test(text) && /разрешени/iu.test(text)) {
    const denied = /(?:без|нет|отсутству[\p{L}]*|не\s+(?:име[\p{L}]*|получ[\p{L}]*|выда[\p{L}]*))[^.!?;]{0,90}разрешени/iu.test(text) ||
      /разрешени(?:(?!гаранти)[^.!?;]){0,160}(?:отсутству[\p{L}]*|нет|не\s+(?:выда[\p{L}]*|получ[\p{L}]*|имеется))/iu.test(text) || sharedPostfixAbsence;
    const allowed = !denied && !negation.test(text) && /(?:име[\p{L}]*|получ[\p{L}]*|выдан[\p{L}]*|действу[\p{L}]*)[^.!?;]{0,90}разрешени|разрешени[^.!?;]{0,160}(?:имеется|выдано|получено|действует)/iu.test(text);
    // An individually numbered permit's absence does not establish absence of every MIO permission.
    if (denied && !/разрешени[^.!?;]{0,50}(?:№|KZ\d{2}|номер)/iu.test(text)) {
      const bankRoute = /банк[\p{L}\s]{0,30}второго уровня|участи[\p{L}\s]{0,15}БВУ/iu.test(text);
      const frameRoute = /после возведения каркаса/iu.test(text);
      if (bankRoute) absent.push("mio_bank_participation");
      if (frameRoute) absent.push("mio_after_frame");
      if (!bankRoute && !frameRoute) absent.push(...MIO_ROUTES);
    }
    if (allowed) {
      if (/банк[\p{L}\s]{0,30}второго уровня|участи[\p{L}\s]{0,15}БВУ/iu.test(text)) present.push("mio_bank_participation");
      else if (/после возведения каркаса/iu.test(text)) present.push("mio_after_frame");
      else present.push(...MIO_ROUTES);
    }
  }
  return { absent, present };
}
function homeportalObservations(capture: LegalBasisCapture, input: Input): Observation[] {
  const metadata = record(capture.metadata.legalBasis);
  const name = field(capture, "basicData.name");
  const number = field(capture, "basicData.warranty_number");
  const label = field(capture, "basicData.authority.name");
  const issued = field(capture, "issued_at");
  if (!name || !namedTarget(name.value, input.target) || !number || !label) return [];
  const city = record(capture.metadata.sourceCity);
  const sourceCities = [city.name_ru, city.name_kz, city.name_en].filter((value): value is string => typeof value === "string");
  if (sourceCities.length && !sourceCities.some(value => cityName(value) === cityName(input.target.city))) return [];
  if (metadata.rawNumber !== undefined && String(metadata.rawNumber).trim() !== number.value.trim() ||
    metadata.rawAuthorityLabel !== undefined && String(metadata.rawAuthorityLabel).trim() !== label.value.trim() ||
    typeof metadata.rawIssueDate === "string" && (!issued || metadata.rawIssueDate.trim() !== issued.value.trim())) return [];
  const issuedAt = issued ? day(issued.value) : null;
  if (issuedAt && issuedAt > day(input.assessmentAt)!) return [];
  const bank = field(capture, "basicData.name_of_stb.name_ru") ?? field(capture, "basicData.name_of_stb.name_kz");
  const evidence = [name.evidence, number.evidence, label.evidence, ...(issued ? [issued.evidence] : []), ...(bank ? [bank.evidence] : [])];
  const common = { from: issuedAt ?? "", through: null, scope: capture.version.scope, evidence, documentNumber: number.value.trim() };
  if (issuedAt && /^KZ\d{2}PDD\d{8}$/iu.test(number.value.trim())) return [{ ...common, routes: MIO_ROUTES, state: "present" }];
  if (issuedAt && /гарант/iu.test(label.value) && /^ДПГ[-\s]*\d[\d\s/-]*\/\d+$/iu.test(number.value.trim())) return [{ ...common, routes: ["khc_guarantee"], state: "present" }];
  // VWE is only a construction notification. Unresolved bank or unfamiliar permission records cannot close the alternatives check.
  if (/^Участие БВУ$/iu.test(label.value) || bank || /гарант/iu.test(label.value) ||
    /^KZ\d{2}PDD\d{8}$/iu.test(number.value.trim()) ||
    /^Разрешение МИО$/iu.test(label.value) && !/^KZ\d{2}VWE\d{8}$/iu.test(number.value.trim())) {
    return [{ ...common, routes: ROUTES, state: "unresolved" }];
  }
  return [];
}
function guaranteeObservations(capture: LegalBasisCapture, input: Input): Observation[] {
  const result: Observation[] = [];
  for (const value of Array.isArray(capture.metadata.rows) ? capture.metadata.rows : []) {
    const row = record(value);
    const cells = Array.isArray(row.cells) && row.cells.every((cell): cell is string => typeof cell === "string") ? row.cells : [];
    const text = cells.join("\n");
    const descriptionText = String(row.projectDescription ?? "");
    const signedAt = day(row.signedAt);
    if (typeof row.contractNumber !== "string" || signedAt && signedAt > day(input.assessmentAt)! ||
      !namedTarget(descriptionText || String(row.projectName ?? ""), input.target) || /расторгнут|аннулирован|прекращен/iu.test(text)) continue;
    const cities = [...descriptionText.matchAll(/(?:^|[^\p{L}])(?:г\.|город(?:а|е)?)\s*([^,.;»"()\n]+)/giu)];
    if (cities.length && !cities.some(match => cityInText(match[1]!, input.target.city))) continue;
    const rawContract = cells[1]?.match(/ДПГ\s*-?\s*\d[\d\s/-]*\/\s*\d+/iu)?.[0];
    const contract = rawContract && rawContract.replace(/\s+/gu, "") === row.contractNumber ? literal(capture, rawContract) : null;
    const description = literal(capture, descriptionText);
    const signed = cells[2] && day(cells[2].replace(/\s+/gu, "")) === signedAt ? literal(capture, cells[2]) : null;
    if (!contract || !description) continue;
    const sourceScope = statementScope(descriptionText, capture, input.target);
    // A heading and a legal description naming different queues do not grant both queues a guarantee.
    const queueNumbers = new Set([...normalized(descriptionText).matchAll(/(?:очеред[ьи]|кезек)\s*(\d+)|(?:^|\s)(\d+)\s*(?:я\s*)?очередь/gu)].map(match => match[1] ?? match[2]));
    const ambiguousQueues = queueNumbers.size > 1 && !/(?:очеред[ьи]|кезек)\s*\d+\s*(?:,|и)\s*\d+|\d+\s*(?:,|и)\s*\d+\s*очеред[ьи]|очередь\s*\d+\s+и\s+очередь\s*\d+/iu.test(descriptionText);
    const verified = row.status === "extracted" && !!signedAt && !!signed && !!sourceScope && !ambiguousQueues;
    result.push({ routes: ["khc_guarantee"], state: verified ? "present" : "unresolved", from: signedAt ?? "", through: null,
      scope: verified ? sourceScope! : capture.version.scope, evidence: [description, contract, ...(signed ? [signed] : [])], documentNumber: row.contractNumber });
  }
  return result;
}
function publicationObservations(capture: LegalBasisCapture, input: Input): Observation[] {
  const result: Observation[] = [];
  for (const fragment of capture.fragments) {
    const units: TextUnit[] = [...fragment.text.matchAll(/[^\n]+/gu)].map(match => ({ text: match[0].trim(), start: match.index! + match[0].indexOf(match[0].trim()), end: match.index! + match[0].trimEnd().length })).filter(unit => unit.text);
    let heading: TextUnit | null = null;
    for (let index = 0; index < units.length; index++) {
      const unit = units[index]!;
      const listRow = /^(?:[-—•*]\s*|\d+[.)]\s*)?(?:М?ЖК\s|жил[\p{L}\s]{0,20}комплекс|ТОО\s)/iu.test(unit.text);
      const propositions = routePropositions(unit.text);
      const enumeration = /(?:[:：]|а именно[:：]?)\s*$/iu.test(unit.text);
      if (enumeration && (propositions.absent.length || propositions.present.length)) heading = unit;
      else if (!listRow || propositions.present.length || propositions.absent.length) heading = null;
      const names = [...unit.text.matchAll(/М?ЖК\s*[«"“]([^»"”]+)[»"”]/giu)];
      // Separate article lists and mixed-object prose never donate a proposition to an unrelated mention.
      const complexCount = [...unit.text.matchAll(/(?:^|[^\p{L}])М?ЖК(?=\s|[«"“])/giu)].length;
      const mixedObjects = (complexCount > 1 || names.some(match => !namedTarget(match[1]!, input.target))) &&
        !/(?:а именно|следующ[\p{L}\s]{0,30}комплекс)[^:]*:/iu.test(unit.text);
      if (namedTarget(unit.text, input.target) && !mixedObjects) {
        const source = heading && listRow ? `${heading.text}\n${unit.text}` : unit.text;
        const scope = statementScope(source, capture, input.target);
        const period = findingPeriod(source, capture);
        if (!scope || !period) continue;
        const evidence = [...(heading && listRow ? [citation(fragment, heading.start, heading.end)] : []), citation(fragment, unit.start, unit.end)];
        const routes = heading && listRow ? routePropositions(heading.text) : propositions;
        if (capture.version.extractionStatus === "ready" && routes.absent.length) result.push({ routes: routes.absent, state: "absent", ...period, scope, evidence });
        if (routes.present.length) {
          const expiry = new RegExp(`(?:действует|действительно|действительна|срок[^.!?]{0,30}действия)[^.!?]{0,60}(?:до|по)\\s+(${DATE})`, "iu").exec(source);
          const expiresAt = expiry ? day(expiry[1]) : null;
          result.push({ routes: routes.present, state: expiry && !expiresAt ? "unresolved" : "present", from: period.from,
            through: expiresAt ?? (new RegExp(`с\\s+${DATE}\\s+(?:по|до)\\s+${DATE}`, "iu").test(source) ? period.through : null), scope, evidence });
        }
        if (/аннулирован|отозван|прекращен/iu.test(unit.text)) {
          // Parse known document numbers before the generic № label can consume their following description.
          const number = /KZ\d{2}PDD\d{8}|ДПГ[-\s]*\d[\d\s/-]*\/\d+/iu.exec(unit.text) ??
            /№\s*([^,;\n]+?)(?=\s+(?:от|аннулирован|отозван|прекращен)|$)/iu.exec(unit.text);
          if (number) result.push({ routes: /гаранти/iu.test(unit.text) ? ["khc_guarantee"] : MIO_ROUTES, state: "revoked", from: period.from,
            through: null, scope, evidence, documentNumber: (number[1] ?? number[0]).replace(/^№\s*/u, "").trim() });
        }
      }
      // A complete, jurisdiction-explicit "only" list is different from not finding a row in a registry.
      if (capture.version.extractionStatus !== "ready" || !cityInText(unit.text, input.target.city) ||
        !/(?:на территории города|в городе)/iu.test(unit.text) || /район|программ|заяв[кок]|обращени/iu.test(unit.text) ||
        !/(?:только\s+(?:по|у)\s+М?ЖК|полный\s+перечень|исчерпывающ[\p{L}\s]{0,30}перечень)/iu.test(unit.text) ||
        !capture.fragments.some(candidate => namedTarget(candidate.text, input.target))) continue;
      let list = unit.text;
      let end = unit.end;
      if (enumeration) {
        for (let next = index + 1; next < units.length; next++) {
          if (!/^(?:[-—•*]\s*|\d+[.)]\s*)?М?ЖК\s/iu.test(units[next]!.text)) break;
          list += `\n${units[next]!.text}`;
          end = units[next]!.end;
        }
      }
      if (!/М?ЖК\s*[«"“]/iu.test(list)) continue;
      const period = findingPeriod(list, capture);
      if (!period) continue;
      const guaranteed = /(?:гаранти[^.!?;]{0,100}(?:имеется|имеются|выдана|выданы|получена|получены)|(?:имеют|имеющих|имеется|выданы|получены)[^.!?;]{0,100}гаранти)/iu.test(list) && GUARANTOR.test(list);
      const permitted = EQUITY.test(list) && /разрешени[^.!?;]{0,160}(?:имеется|имеются|выдано|выданы)|(?:имеют|имеющих|выдано|выданы)[^.!?;]{0,100}разрешени/iu.test(list) &&
        !/банк|БВУ|после возведения каркаса/iu.test(list);
      const routes = guaranteed ? ["khc_guarantee"] as const : permitted ? MIO_ROUTES : [];
      if (routes.length) {
        const included = namedTarget(list, input.target);
        result.push({ routes, state: included ? PART.test(list) ? "unresolved" : "present" : "absent", from: period.from,
          through: included ? null : period.through, scope: capture.version.scope, evidence: [citation(fragment, unit.start, end)] });
      }
    }
  }
  return result;
}

/**
 * Selected public extractions only. bindingVerified is a physical-object assertion, not a BIN/name guess.
 * Absence is dated affirmative official evidence; missing searches/permits never supply a route.
 * The caller must supply all selected relevant captures, including potential counterevidence.
 * assessmentAt may be historical; a later basis blocks today's absence without changing earlier dated findings.
 */
export function deriveVerifiedLegalBasisFactors(input: Input): VerifiedRiskFact[] {
  const assessmentDay = day(input.assessmentAt);
  if (!input.bindingVerified || !input.scope.projectId || !input.target.name.trim() || !input.target.city.trim() || !assessmentDay) return [];
  const captures = input.captures.filter(capture => overlapping(capture.version.scope, input.scope));
  const observations: Observation[] = [];
  let incompleteCheck = false;
  for (const capture of captures) {
    if (!admissible(capture, input.scope)) {
      // An unusable potentially relevant official capture cannot silently disappear from the contrary-evidence check.
      if (supported(capture)) incompleteCheck = true;
      continue;
    }
    if (capture.sourceId === "homeportal-detail" || capture.sourceId === "homeportal-search") observations.push(...homeportalObservations(capture, input));
    else if (capture.sourceId === "khc-guarantee-register") observations.push(...guaranteeObservations(capture, input));
    else observations.push(...publicationObservations(capture, input));
  }
  const effective = observations.filter(observation => observation.from <= assessmentDay && (!observation.through || observation.through >= assessmentDay) && overlapping(observation.scope, input.scope));
  const revocations = effective.filter(observation => observation.state === "revoked");
  // A specific revocation does not resolve an unfamiliar or undated possible legal basis.
  const alternatives = effective.filter(observation => (observation.state === "present" || observation.state === "unresolved") && !(observation.state === "present" && revocations.some(revocation =>
    !!observation.documentNumber && normalized(revocation.documentNumber ?? "") === normalized(observation.documentNumber) &&
    revocation.from >= observation.from && covering(revocation.scope, observation.scope) && revocation.routes.some(route => observation.routes.includes(route)))));
  const positives = alternatives.filter(observation => observation.state === "present");
  const absences = effective.filter(observation => observation.state === "absent");
  const unresolved = alternatives.some(observation => observation.state === "unresolved");
  const conflict = positives.some(positive => absences.some(absence => overlapping(absence.scope, positive.scope) &&
    absence.routes.some(route => positive.routes.includes(route)) && absence.from >= positive.from));
  let state: "confirmed" | "not_confirmed";
  let supporting: Observation[];
  if (positives.some(positive => covering(positive.scope, input.scope)) && !conflict) {
    state = "not_confirmed";
    supporting = positives.filter(positive => covering(positive.scope, input.scope));
  } else {
    if (positives.length || unresolved || incompleteCheck) return [];
    const parts = input.scope.partIds.length ? input.scope.partIds : [null];
    if (!parts.every(part => ROUTES.every(route => absences.some(absence => absence.routes.includes(route) &&
      covering(absence.scope, { ...input.scope, partIds: part ? [part] : [] }))))) return [];
    state = "confirmed";
    supporting = [...absences, ...revocations];
  }
  const evidence = [...new Map(supporting.flatMap(observation => observation.evidence).map(item => [`${item.evidenceId}:${item.start}:${item.end}`, item])).values()];
  const fragments = captures.flatMap(capture => capture.fragments);
  if (!evidence.length || evidence.some(item => {
    const fragment = fragments.find(candidate => candidate.id === item.evidenceId && candidate.sourceVersionId === item.sourceVersionId);
    return !fragment || item.start < 0 || item.end > fragment.text.length || fragment.text.slice(item.start, item.end) !== item.quote;
  })) return [];
  return [{ factor: "R1", state, criterion: RISK_CRITERIA.R1, verifiedBy: "deterministic", scope: input.scope, evidence,
    explanation: state === "confirmed" ? "Датированные официальные сведения подтверждают отсутствие гарантии КЖК и разрешения МИО по обоим способам для указанного объекта и периода; проверены переданные альтернативные основания." :
      "Для указанного объекта и периода сохранено положительное подтверждение альтернативного законного основания. Отсутствие отдельного разрешения не подтверждает R1.",
    details: { verificationMethod: "official_all_legal_routes_v1", assessmentAt: input.assessmentAt, applicableRoutes: [...ROUTES],
      absentRoutes: state === "confirmed" ? [...ROUTES] : [], alternativeBasisChecked: true,
      checkedSourceVersionIds: [...new Set(captures.map(capture => capture.version.id))].sort(),
      presentAlternativeBases: state === "not_confirmed" ? [...new Set(supporting.map(observation =>
        observation.routes.length === 1 ? observation.routes[0]! : "mio_unspecified"))] : [],
      findingPeriods: supporting.map(observation => ({ state: observation.state, from: observation.from, through: observation.through, sourceVersionIds: [...new Set(observation.evidence.map(item => item.sourceVersionId))] })) } }];
}
