import { parseSourceDate } from "./facts.js";
import { normalizeText } from "./hash.js";
import type { ExtractedPage, Provenance, TextFragment } from "./types.js";

export type ProgressMetricKind = "overall_physical_readiness" | "cumulative_smr" | "cumulative_smr_and_other" | "unspecified_readiness" | "work_section" | "financial_utilization";
export interface ProgressMeasurementCandidate {
  id: string;
  role: "developer_statement" | "independent_measurement" | "unattributed_statement";
  readyPercent: number;
  metricKind: ProgressMetricKind;
  measurementBasisId: string;
  metricLabel: string;
  denominatorLabel: string;
  measuredAt: string;
  datePrecision: "day" | "month";
  dateBasis: "explicit_measurement" | "reporting_cutoff";
  reportingPeriod?: { from: string; through: string };
  objectLabel: string;
  partLabel: string | null;
  /** Unqualified reports remain unqualified until their exact extent is confirmed; never automatically all blocks. */
  extent: "whole_project" | "part_set" | "unqualified";
  attributionLabel: string;
  provenance: { value: Provenance[]; date: Provenance[]; metric: Provenance[]; object: Provenance[]; attribution: Provenance[] };
  comparison?: { id: string; basis: string; provenance: Provenance[] };
}
export interface EngineeringProgressExtraction {
  measurements: ProgressMeasurementCandidate[];
  reportingPeriod: { from: string; through: string; provenance: Provenance[] } | null;
  status: "ready" | "partial" | "needs_ocr";
  warnings: string[];
}

interface PositionedFragment extends TextFragment { bounds: [number, number, number, number] }
interface VisualLine { y: number; height: number; fragments: PositionedFragment[]; text: string }

function visualLines(page: ExtractedPage): VisualLine[] {
  const fragments = page.fragments.filter((fragment): fragment is PositionedFragment => Boolean(fragment.text.trim() && fragment.bounds &&
    fragment.bounds.every(Number.isFinite) && fragment.bounds[2] > 0 && fragment.bounds[3] > 0)).sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0]);
  const lines: VisualLine[] = [];
  for (const fragment of fragments) {
    const previous = lines.at(-1);
    if (previous && Math.abs(previous.y - fragment.bounds[1]) <= Math.min(previous.height, fragment.bounds[3]) * 0.45) previous.fragments.push(fragment);
    else lines.push({ y: fragment.bounds[1], height: fragment.bounds[3], fragments: [fragment], text: "" });
  }
  for (const line of lines) {
    line.fragments.sort((a, b) => a.bounds[0] - b.bounds[0]);
    line.text = normalizeText(line.fragments.map(fragment => fragment.text).join(" "));
  }
  return lines;
}

function originalProvenance(sourceUrl: string, page: ExtractedPage, fragments: readonly TextFragment[]): Provenance[] {
  return fragments.map(fragment => ({ sourceUrl, page: page.number, locator: fragment.locator ?? `page:${page.number}:text:${fragment.start}-${fragment.end}`,
    quote: fragment.text, ...(fragment.bounds ? { bounds: fragment.bounds } : {}) }));
}

function spanProvenance(sourceUrl: string, page: ExtractedPage, start: number, end: number): Provenance[] {
  const intersecting = page.fragments.filter(fragment => fragment.start < end && fragment.end > start);
  if (intersecting.length) return originalProvenance(sourceUrl, page, intersecting);
  return [{ sourceUrl, page: page.number, locator: `page:${page.number}:text:${start}-${end}`, quote: page.text.slice(start, end) }];
}

function sourceContext(pages: readonly ExtractedPage[], sourceUrl: string): {
  period: EngineeringProgressExtraction["reportingPeriod"];
  object: { label: string; provenance: Provenance[] } | null;
  issuer: { label: string; provenance: Provenance[] } | null;
} {
  const periods: NonNullable<EngineeringProgressExtraction["reportingPeriod"]>[] = [];
  const objects: { label: string; provenance: Provenance[] }[] = [];
  const issuers: { label: string; provenance: Provenance[] }[] = [];
  const engineeringHeading: Provenance[] = [];
  for (const page of pages) {
    for (const match of page.text.matchAll(/Отчетный\s+период\s+мониторинга\s*:\s*с\s*(\d{1,2}\.\d{1,2}\.\d{4})\s*(?:года|г\.)?\s*по\s*(\d{1,2}\.\d{1,2}\.\d{4})/giu)) {
      const from = parseSourceDate(match[1]!);
      const through = parseSourceDate(match[2]!);
      if (from?.precision === "day" && through?.precision === "day" && from.value <= through.value) periods.push({ from: from.value, through: through.value,
        provenance: spanProvenance(sourceUrl, page, match.index, match.index + match[0].length) });
    }
    for (const match of page.text.matchAll(/Информация\s+по\s+проекту\s*:\s*(«[^«»]+»[^\n]*|[^\n]+)/giu)) {
      objects.push({ label: normalizeText(match[1]!), provenance: spanProvenance(sourceUrl, page, match.index, match.index + match[0].length) });
    }
    for (const match of page.text.matchAll(/Круг\s+лиц\s+представляющих\s*:\s*([^\n]+?)(?:,\s*БИН\s*\d{12}|$)/gimu)) {
      issuers.push({ label: normalizeText(match[1]!), provenance: spanProvenance(sourceUrl, page, match.index, match.index + match[0].length) });
    }
    const title = /Отчет\s+инжиниринговой\s+компании/iu.exec(page.text);
    if (title) engineeringHeading.push(...spanProvenance(sourceUrl, page, title.index, title.index + title[0].length));
  }
  const distinctPeriods = [...new Map(periods.map(period => [`${period.from}/${period.through}`, period])).values()];
  const distinctObjects = [...new Map(objects.map(object => [object.label, object])).values()];
  const distinctIssuers = [...new Map(issuers.map(issuer => [issuer.label, issuer])).values()];
  return { period: distinctPeriods.length === 1 ? distinctPeriods[0]! : null, object: distinctObjects.length === 1 ? distinctObjects[0]! : null,
    issuer: distinctIssuers.length === 1 && engineeringHeading.length ? { label: distinctIssuers[0]!.label, provenance: [...distinctIssuers[0]!.provenance, ...engineeringHeading] } : null };
}

/** Named table, column and total identities and native coordinates select cells; no nearest-percent or plan substitution. */
export function extractKhcEngineeringProgress(pages: readonly ExtractedPage[], sourceUrl: string): EngineeringProgressExtraction {
  const context = sourceContext(pages, sourceUrl);
  const warnings: string[] = [];
  const measurements: ProgressMeasurementCandidate[] = [];
  let identifiedTable = false;
  for (const page of pages) {
    const lines = visualLines(page);
    const table = lines.find(line => /^Таблица\s*3\s*$/iu.test(line.text));
    if (!table || !/О\s+ходе\s+выполнения\s+строительно[-\s]монтажных\s+работ/iu.test(page.text)) continue;
    identifiedTable = true;
    const actuals = page.fragments.filter((fragment): fragment is PositionedFragment => Boolean(fragment.bounds && fragment.bounds[3] > 0 && /^Факт\s+с\s+нарастающим\s*,?$/iu.test(fragment.text.trim())));
    if (actuals.length !== 1) { warnings.push(`Таблица 3, страница ${page.number}: заголовок фактического накопленного процента неоднозначен или не читается.`); continue; }
    const actual = actuals[0]!;
    const namedHeaders = page.fragments.filter((fragment): fragment is PositionedFragment => Boolean(fragment.bounds && fragment.bounds[3] > 0 &&
      /^(?:План\s+с\s+нарастающим|Факт\s+с\s+нарастающим|Отклонение\s+по\s+нарастающему)/iu.test(fragment.text.trim()) &&
      Math.abs(fragment.bounds[1] - actual.bounds[1]) <= actual.bounds[3]));
    const plan = namedHeaders.filter(header => /^План/iu.test(header.text));
    const deviation = namedHeaders.filter(header => /^Отклонение/iu.test(header.text));
    if (plan.length !== 1 || deviation.length !== 1 || plan[0]!.bounds[0] >= actual.bounds[0] || deviation[0]!.bounds[0] <= actual.bounds[0]) {
      warnings.push(`Таблица 3, страница ${page.number}: соседние именованные колонки не установлены; значения не угадываются.`); continue;
    }
    const actualCenter = actual.bounds[0] + actual.bounds[2] / 2;
    const left = (plan[0]!.bounds[0] + plan[0]!.bounds[2] / 2 + actualCenter) / 2;
    const right = (deviation[0]!.bounds[0] + deviation[0]!.bounds[2] / 2 + actualCenter) / 2;
    const unit = page.fragments.filter(fragment => fragment.bounds && fragment.text.trim() === "%" && fragment.bounds[0] >= left && fragment.bounds[0] <= right &&
      fragment.bounds[1] >= actual.bounds[1] && fragment.bounds[1] <= actual.bounds[1] + actual.bounds[3] * 3);
    const monthlyPlan = page.fragments.filter((fragment): fragment is PositionedFragment => Boolean(fragment.bounds && fragment.bounds[3] > 0 &&
      /^План\s*,?$/iu.test(fragment.text.trim()) && Math.abs(fragment.bounds[1] - actual.bounds[1]) <= actual.bounds[3] && fragment.bounds[0] < plan[0]!.bounds[0]));
    if (monthlyPlan.length !== 1) { warnings.push(`Таблица 3, страница ${page.number}: граница названий строк не установлена; соседние проценты не используются.`); continue; }
    if (unit.length !== 1) { warnings.push(`Таблица 3, страница ${page.number}: единица % фактической накопленной колонки не установлена.`); continue; }
    // Table 3 can end on the immediately following, equally sized landscape page.
    // Reuse its named columns only for a heading-free continuation beginning with a numbered row.
    const next = pages.find(candidate => candidate.number === page.number + 1);
    const rowLabel = (line: VisualLine) => normalizeText(line.fragments
      .filter(fragment => fragment.bounds[0] + fragment.bounds[2] < monthlyPlan[0]!.bounds[0])
      .map(fragment => fragment.text).join(" ")).replace(/^\d+\s+/u, "");
    const continuation = !lines.some(line => /^Всего\s*\(\s*СМР\s*\+\s*Прочее\s*\)$/iu.test(rowLabel(line))) &&
      next && page.width !== undefined && page.height !== undefined &&
      next.width === page.width && next.height === page.height && /^\s*\d+\s+\p{L}/u.test(next.text) &&
      !/Таблица\s*\d|^\s*\d+\.\s+\p{L}/imu.test(next.text) ? next : null;
    const continuationLines = continuation ? visualLines(continuation) : [];
    const tableEnd = continuationLines.findIndex(line => /^Всего\s*\(\s*СМР\s*\+\s*Прочее\s*\)$/iu.test(rowLabel(line)));
    const rows = [
      ...lines.map(line => ({ line, rowPage: page })),
      ...(continuation ? continuationLines.slice(0, tableEnd < 0 ? undefined : tableEnd + 1).map(line => ({ line, rowPage: continuation })) : []),
    ];
    for (const { line, rowPage } of rows) {
      const labelFragments = line.fragments.filter(fragment => fragment.bounds[0] + fragment.bounds[2] < monthlyPlan[0]!.bounds[0]);
      // Exclude the ordinal cell; its position cannot supply a measurement or denominator.
      const rowText = rowLabel(line);
      const kind = /^Всего\s*\(\s*только\s+СМР\s*\)$/iu.test(rowText) ? "cumulative_smr" :
        /^Всего\s*\(\s*СМР\s*\+\s*Прочее\s*\)$/iu.test(rowText) ? "cumulative_smr_and_other" : null;
      if (!kind) continue;
      if ((rowPage === page && line.y <= actual.bounds[1]) || !context.period || !context.object || !context.issuer) continue;
      const values = line.fragments.filter(fragment => {
        const center = fragment.bounds[0] + fragment.bounds[2] / 2;
        return center > left && center < right;
      });
      const literal = values.map(fragment => fragment.text.trim()).join("");
      if (!/^\d{1,3}(?:[.,]\d+)?$/u.test(literal) || values.some(fragment => fragment.bounds[0] < left || fragment.bounds[0] + fragment.bounds[2] > right) || Number(literal.replace(",", ".")) > 100) {
        warnings.push(`Таблица 3, страница ${rowPage.number}, ${rowText}: единственная фактическая ячейка не прочитана.`); continue;
      }
      const rowLabelFragments = labelFragments.filter(fragment => !/^\d+$/u.test(fragment.text.trim()));
      const objectParts = mentionedParts(context.object.label);
      measurements.push({ id: `khc:table3:page:${rowPage.number}:${kind}`, role: "independent_measurement", readyPercent: Number(literal.replace(",", ".")),
        metricKind: kind, measurementBasisId: `khc_table3:${kind}`, metricLabel: actual.text.trim(), denominatorLabel: rowText,
        measuredAt: context.period.through, datePrecision: "day", dateBasis: "reporting_cutoff", reportingPeriod: { from: context.period.from, through: context.period.through },
        objectLabel: context.object.label, partLabel: objectParts.length === 1 ? objectParts[0]! : null, extent: objectParts.length === 1 ? "part_set" : "unqualified", attributionLabel: context.issuer.label,
        provenance: { value: originalProvenance(sourceUrl, rowPage, values), date: context.period.provenance,
          metric: [...originalProvenance(sourceUrl, page, [actual, ...unit]), ...originalProvenance(sourceUrl, rowPage, rowLabelFragments)], object: context.object.provenance, attribution: context.issuer.provenance } });
    }
  }
  if (!context.period) warnings.push("Явный период мониторинга не установлен однозначно; дата публикации или загрузки не подставляется.");
  if (!context.object) warnings.push("Наименование объекта в отчете не установлено однозначно.");
  if (!context.issuer) warnings.push("Авторство инжиниринговой компании не прочитано; размещение на khc.kz само по себе не подтверждает независимое измерение.");
  if (!identifiedTable) warnings.push("Таблица 3 о ходе СМР не прочитана; проценты из других таблиц не подставляются.");
  for (const kind of ["cumulative_smr", "cumulative_smr_and_other"] as const) {
    const sameMetric = measurements.filter(measurement => measurement.metricKind === kind);
    if (sameMetric.length !== 1) {
      for (let index = measurements.length - 1; index >= 0; index--) if (measurements[index]!.metricKind === kind) measurements.splice(index, 1);
      warnings.push(`Единственный итог ${kind} не установлен; дубли или недостающие ячейки не разрешаются выбором удобного значения.`);
    }
  }
  return { measurements, reportingPeriod: context.period, status: !pages.some(page => page.text.trim()) ? "needs_ocr" : measurements.length === 2 && !warnings.length ? "ready" : "partial", warnings };
}

const DATE_LITERAL = "(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s*[.]\\s*\\d{1,2}\\s*[.]\\s*\\d{4}|\\d{1,2}\\s+[а-яәғқңөұүһіё]+\\s+\\d{4}|[а-яәғқңөұүһіё]+\\s+\\d{4})";

function explicitDates(text: string): { value: string; precision: "day" | "month"; literal: string }[] {
  const result: { value: string; precision: "day" | "month"; literal: string }[] = [];
  const pattern = new RegExp(`(?:по\\s+состоянию\\s+на|на\\s+дату|на|за)\\s+(${DATE_LITERAL})`, "giu");
  for (const match of text.matchAll(pattern)) {
    const parsed = parseSourceDate(normalizeText(match[1]!));
    if (parsed && (parsed.precision === "day" || parsed.precision === "month")) result.push({ value: parsed.value, precision: parsed.precision, literal: match[0] });
  }
  return result;
}

/** Declensions of the same source part do not introduce a second part; different designators do. Keep the first literal label. */
function mentionedParts(text: string): string[] {
  const labels = new Map<string, string>();
  for (const match of text.matchAll(/(блок(?:а|у|ом|е)?|корпус(?:а|у|ом|е)?|очеред(?:ь|и|ью)|секци(?:я|и|ю|ей))\s+[«"']?([\p{L}\d-]+)/giu)) {
    const family = match[1]!.toLowerCase().replace(/^(блок|корпус|очеред|секци).*$/u, "$1");
    const key = `${family}:${normalizeText(match[2]!).toLowerCase()}`;
    if (!labels.has(key)) labels.set(key, match[0]);
  }
  return [...labels.values()];
}

function literalObject(text: string): { label: string; partLabel: string | null; extent: ProgressMeasurementCandidate["extent"] } | null {
  const objects = [...text.matchAll(/(?:М?ЖК|жил(?:ого|ой|ому)\s+комплекс[а-я]*)\s*[«"“][^»"”\n]{2,100}[»"”]/giu)];
  const uniqueObjects = [...new Map(objects.map(match => [normalizeText(match[0]).toLowerCase(), match[0]])).values()];
  const uniqueParts = mentionedParts(text);
  if (uniqueObjects.length !== 1 || uniqueParts.length > 1) return null;
  return { label: uniqueObjects[0]!, partLabel: uniqueParts[0] ?? null, extent: uniqueParts.length ? "part_set" : /в\s+целом|всего\s+(?:жилого\s+)?(?:комплекса|объекта)|весь\s+(?:жилой\s+)?комплекс/iu.test(text) ? "whole_project" : "unqualified" };
}

/** Literal dated achieved statements only. Caller role is existing acquisition attribution, not configured-domain ownership proof. */
export function extractProgressMeasurements(input: { sourceUrl: string; text?: string; pages?: readonly ExtractedPage[]; role?: "developer_statement" | "unattributed_statement" }): ProgressMeasurementCandidate[] {
  const pages = input.pages ?? [{ number: 1, text: input.text ?? "", fragments: [{ text: input.text ?? "", start: 0, end: (input.text ?? "").length, locator: "text:0" }] }];
  const measurements: ProgressMeasurementCandidate[] = [];
  for (const page of pages) {
    for (const fragment of page.fragments) {
      const text = fragment.text.trim();
      // Context is retained intact and bounded. Plans, work sections, funds and visual guesses never become achieved overall readiness.
      if (text.length > 600 || !/готовност|дайындық/iu.test(text) || !/%/u.test(text) ||
        /(?:план(?:ов|ируется|ируем|овая)|будет|достигнет|целев|ожидаем|фундамент|котлован|бюджет|финанс|освоени|по\s+фото|визуальн|СМР|строительно[-\s]монтажн)/iu.test(text) ||
        /не\s+(?:соответств\S*|составля\S*|достиг\S*)\s+(?:готовност\S*\s+)?\d|менее\s+\d|более\s+\d|около\s+\d|до\s+\d{1,3}\s*%|[~≈]/iu.test(text) ||
        /(?:ИИН|ЖСН)\s*[:№]?\s*\d|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d{10,}|(?:\+7|8)\s*\(\d{3}\)\s*\d/iu.test(text)) continue;
      const object = literalObject(text);
      const dates = explicitDates(text);
      if (!object || !dates.length) continue;
      const percents = [...text.matchAll(/(?<![\d.,])(?<value>\d{1,3}(?:[.,]\d+)?)\s*%/gu)];
      if (percents.some(match => Number(match.groups!.value!.replace(",", ".")) > 100)) continue;
      const proof: Provenance = { sourceUrl: input.sourceUrl, page: page.number, locator: fragment.locator ?? `page:${page.number}:text:${fragment.start}-${fragment.end}`, quote: fragment.text,
        ...(fragment.bounds ? { bounds: fragment.bounds } : {}) };
      const developerAttribution = /(?:по\s+(?:заявлению|данным|информации)\s+(?:застройщика|девелопера)|застройщик\s+(?:заявил|сообщил|указал)|заявленн[а-я]*\s+застройщиком)/iu.exec(text);
      const inspected = /(?:фактическ[а-я]*\s+готовност[а-я]*|(?:проверка|обследование|инспекция)[^%]{0,100}?(?:установил[а-я]*|показал[а-я]*|выявил[а-я]*))/iu.exec(text);
      const metric = /строительн[а-я]*\s+готовност[а-я]*|физическ[а-я]*\s+готовност[а-я]*/iu.exec(text);
      const metricLabel = metric?.[0] ?? /готовност[а-я]*/iu.exec(text)?.[0];
      if (!metricLabel) continue;
      if (percents.length === 2 && developerAttribution && inspected && developerAttribution.index < inspected.index && percents[0]!.index < inspected.index && percents[1]!.index > inspected.index) {
        const claimDates = explicitDates(text.slice(0, inspected.index));
        const observedDates = explicitDates(text.slice(inspected.index));
        const sharedDate = dates.length === 1 && text.indexOf(dates[0]!.literal) < developerAttribution.index ? dates[0] : undefined;
        const claimedDate = claimDates.length === 1 ? claimDates[0] : sharedDate;
        const observedDate = observedDates.length === 1 ? observedDates[0] : sharedDate;
        if (!claimedDate || !observedDate) continue;
        const comparison = { id: `inspection:${page.number}:${fragment.start}`, basis: text, provenance: [proof] };
        for (const [index, role, date, attributionLabel] of [[0, "developer_statement", claimedDate, developerAttribution[0]], [1, "independent_measurement", observedDate, inspected[0]]] as const) {
          measurements.push({ id: `${comparison.id}:${role}`, role, readyPercent: Number(percents[index]!.groups!.value!.replace(",", ".")),
            metricKind: metric ? "overall_physical_readiness" : "unspecified_readiness", measurementBasisId: metric ? "overall_physical_readiness" : "inspection:object_readiness",
            metricLabel, denominatorLabel: metricLabel, measuredAt: date.value, datePrecision: date.precision, dateBasis: "explicit_measurement",
            extent: object.extent, partLabel: object.partLabel, objectLabel: object.label, attributionLabel, provenance: { value: [proof], date: [proof], metric: [proof], object: [proof], attribution: [proof] }, comparison });
        }
      } else if (percents.length === 1 && dates.length === 1 && !developerAttribution) {
        const independentAttribution = /(?:проверка|обследование|инспекция)[^%]{0,100}?(?:установил[а-я]*|показал[а-я]*|выявил[а-я]*)/iu.exec(text);
        if (inspected && !independentAttribution || !independentAttribution && !/(?:готовност[а-я]*\s*(?:[^%\n]{0,100}?)?(?:составляет|составила|достигла|—|:|-)\s*\d|готов[а-я]*\s+на\s+\d)/iu.test(text)) continue;
        const role = independentAttribution ? "independent_measurement" : input.role ?? "unattributed_statement";
        measurements.push({ id: `statement:${page.number}:${fragment.start}`, role, readyPercent: Number(percents[0]!.groups!.value!.replace(",", ".")),
          metricKind: metric ? "overall_physical_readiness" : "unspecified_readiness", measurementBasisId: metric ? "overall_physical_readiness" : "unspecified_readiness",
          metricLabel, denominatorLabel: metricLabel, measuredAt: dates[0]!.value, datePrecision: dates[0]!.precision, dateBasis: "explicit_measurement",
          extent: object.extent, partLabel: object.partLabel, objectLabel: object.label, attributionLabel: independentAttribution?.[0] ?? (role === "developer_statement" ? object.label : metricLabel),
          provenance: { value: [proof], date: [proof], metric: [proof], object: [proof], attribution: [proof] } });
      }
    }
  }
  return measurements;
}

/** Same grouped facts enter public text and metadata, retaining original page, locator and bounds. Original PDF and text remain private. */
export function progressFactsProjection(input: { sourceUrl: string; measurements: readonly ProgressMeasurementCandidate[] }): Record<string, unknown> {
  if (!input.measurements.length) return { progressMeasurements: [], rawPublicDisplay: false };
  const basis = "https://adilet.zan.kz/rus/docs/Z960000006_ — factual information Art6(4),8(4); bounded measurement facts and exact supporting contexts only, not the original publication";
  const provenance = input.measurements.flatMap(measurement => [...Object.values(measurement.provenance).flat(), ...(measurement.comparison?.provenance ?? [])]);
  const distinct = [...new Map(provenance.map(item => [`${item.sourceUrl}:${item.page ?? ""}:${item.locator}:${item.quote ?? ""}`, item])).values()];
  return { progressMeasurements: input.measurements, publicFactsPermitted: true, publicFactsBasis: basis, rawPublicDisplay: false,
    publicProjection: { kind: "facts", text: JSON.stringify({ sourceUrl: input.sourceUrl, progressMeasurements: input.measurements }), basis, sourceUrl: input.sourceUrl, provenance: distinct } };
}
