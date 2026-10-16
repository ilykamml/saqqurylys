import { RISK_CRITERIA } from "./scoring.js";
import type { AnalysisScope, EvidenceCitation, EvidenceFragment, SourceVersionInput, VerifiedRiskFact } from "./types.js";
import { dateRange, sourceScopeIssues, validateEvidenceCitation } from "./validation.js";

export type ProgressMetricKind = "overall_physical_readiness" | "cumulative_smr" | "cumulative_smr_and_other" | "unspecified_readiness" | "work_section" | "financial_utilization";

/** Admitted deterministic source facts, not model-produced estimates or target percentages. */
export interface ProgressReading {
  materialId: string;
  sourceVersionId: string;
  extractionVersion: string;
  scope: AnalysisScope;
  extent: "whole_project" | "part_set";
  objectLabel: string;
  partLabel: string | null;
  readyPercent: number;
  metricKind: ProgressMetricKind;
  measurementBasisId: string;
  metricLabel: string;
  denominatorLabel: string;
  measuredAt: string;
  dateBasis: "explicit_measurement" | "reporting_cutoff";
  reportingPeriod?: { from: string; through: string };
  attribution: { role: "developer_statement" | "independent_measurement"; label: string; evidence: EvidenceCitation[] };
  evidence: { value: EvidenceCitation[]; date: EvidenceCitation[]; metric: EvidenceCitation[]; object: EvidenceCitation[] };
}

/** An inspection can itself establish the relationship between differently dated readings. */
export interface ProgressComparison {
  kind: "explicit_inspection_comparison";
  basis: string;
  evidence: EvidenceCitation[];
}

export interface VerifiedProgressInput {
  scope: AnalysisScope;
  bindingVerified: boolean;
  claimed: ProgressReading | null;
  observed: ProgressReading | null;
  sourceVersions: readonly SourceVersionInput[];
  fragments: readonly EvidenceFragment[];
  observationCutoffAt: string;
  comparison?: ProgressComparison;
  /** All other admitted current readings in this scope, including counterevidence; never a largest-gap history search. */
  otherReadings?: readonly ProgressReading[];
}

const normalized = (value: string) => value.normalize("NFKC").replace(/ё/giu, "е").replace(/\s+/gu, " ").trim().toLowerCase();
const sameSet = (left: readonly string[], right: readonly string[]) => left.length === right.length && new Set(left).size === left.length && left.every(value => right.includes(value));
const sameScope = (left: AnalysisScope, right: AnalysisScope) => left.projectId === right.projectId && sameSet(left.partIds, right.partIds) && sameSet(left.companyBins, right.companyBins);

/** Public fact projections retain source quotes as JSON strings. Decode for checks, never alter the cited bytes or offsets. */
function citationText(citation: EvidenceCitation): string {
  if (citation.quote.startsWith('"') && citation.quote.endsWith('"')) {
    try {
      const value: unknown = JSON.parse(citation.quote);
      if (typeof value === "string") return value;
    } catch { /* Ordinary source text is not a serialized public quote. */ }
  }
  return citation.quote;
}

function hasValue(evidence: readonly EvidenceCitation[], percent: number): boolean {
  return evidence.some(citation => [...citationText(citation).matchAll(/(?<![\d.,])\d{1,3}(?:[.,]\d+)?(?![\d.,])/gu)]
    .some(match => Number(match[0].replace(",", ".")) === percent));
}

function hasLabel(evidence: readonly EvidenceCitation[], label: string): boolean {
  return Boolean(label.trim()) && evidence.some(citation => normalized(citationText(citation)).includes(normalized(label)));
}

const MONTH_NAMES = [
  ["январ", "қаңтар"], ["феврал", "ақпан"], ["март", "наурыз"], ["апрел", "сәуір"], ["мая", "май", "мамыр"], ["июн", "маусым"],
  ["июл", "шілде"], ["август", "тамыз"], ["сентябр", "қыркүйек"], ["октябр", "қазан"], ["ноябр", "қараша"], ["декабр", "желтоқсан"],
];

function hasDate(evidence: readonly EvidenceCitation[], date: string): boolean {
  const text = evidence.map(citation => normalized(citationText(citation))).join("\n");
  if (text.includes(date.toLowerCase())) return true;
  const parts = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/u.exec(date);
  if (!parts) return false;
  const [, year, month, day] = parts;
  if (day && new RegExp(`(?<!\\d)0?${Number(day)}\\s*[./]\\s*0?${Number(month)}\\s*[./]\\s*${year}(?!\\d)`, "u").test(text)) return true;
  const names = MONTH_NAMES[Number(month) - 1];
  return Boolean(names?.some(name => new RegExp(`${day ? `(?<!\\d)0?${Number(day)}\\s+` : ""}${name}[\\p{L}]*\\s+${year}(?!\\d)`, "iu").test(text)));
}

function citationsValid(citations: readonly EvidenceCitation[], reading: ProgressReading, input: VerifiedProgressInput): boolean {
  return citations.length > 0 && citations.every(citation => citation.sourceVersionId === reading.sourceVersionId &&
    validateEvidenceCitation(citation, input.fragments) === null && input.fragments.some(fragment => fragment.id === citation.evidenceId &&
      fragment.materialId === reading.materialId && fragment.extractionVersion === reading.extractionVersion));
}

function readingValid(reading: ProgressReading, role: ProgressReading["attribution"]["role"], input: VerifiedProgressInput): boolean {
  const cutoff = dateRange(input.observationCutoffAt);
  const measured = dateRange(reading.measuredAt);
  const source = input.sourceVersions.find(version => version.id === reading.sourceVersionId && version.materialId === reading.materialId);
  if (!cutoff || !measured || measured[1] > cutoff[1] || !source || source.identityStatus !== "verified" ||
    source.extractionStatus === "unavailable" || source.extractionStatus === "needs_ocr" || !source.sourceUrl || !source.contentHash.trim() ||
    !sameScope(input.scope, reading.scope) ||
    // R5 asserts a project and its parts, not a brand-wide claim about every publisher participant.
    sourceScopeIssues({ ...reading.scope, companyBins: source.scope.companyBins }, source).length ||
    !["whole_project", "part_set"].includes(reading.extent) || reading.extent === "whole_project" && reading.scope.partIds.length !== 0 ||
    reading.extent === "part_set" && (!reading.scope.partIds.length || !reading.partLabel?.trim()) ||
    !Number.isFinite(reading.readyPercent) || reading.readyPercent < 0 || reading.readyPercent > 100 ||
    !reading.measurementBasisId.trim() || !reading.denominatorLabel.trim() || reading.attribution.role !== role ||
    !["overall_physical_readiness", "cumulative_smr", "cumulative_smr_and_other", "unspecified_readiness"].includes(reading.metricKind) ||
    !["explicit_measurement", "reporting_cutoff"].includes(reading.dateBasis)) return false;
  // Capture, issue and publication dates restrict availability; none replaces the observation date.
  for (const at of [source.fetchedAt, source.issuedAt, source.publishedAt]) {
    if (at === null) continue;
    const range = dateRange(at);
    if (!range || range[1] > cutoff[1]) return false;
  }
  const captured = dateRange(source.fetchedAt)!;
  if (measured[0] > captured[1]) return false;
  const valueContext = reading.evidence.value.map(citationText).join("\n");
  const metricContext = reading.evidence.metric.map(citationText).join("\n");
  const dateContext = reading.evidence.date.map(citationText).join("\n");
  if (/(?:план(?:овый|овая|ируется)|будет|достигнет|целев[а-я]*\s+(?:готовност|показател)|ожидаем)/iu.test(valueContext) ||
    /фундамент|котлован|бюджет|освоени[ея]|финансирован/iu.test(metricContext) ||
    !/(?:период\s+мониторинга|по\s+состоянию\s+на|на\s+дату|(?:^|\s)(?:на|за)\s+\d|(?:на|за)\s+[а-яәғқңөұүһіё]+\s+\d{4})/iu.test(dateContext)) return false;
  if (reading.reportingPeriod) {
    const from = dateRange(reading.reportingPeriod.from);
    const through = dateRange(reading.reportingPeriod.through);
    if (!from || !through || from[0] > through[1] || through[1] > cutoff[1] ||
      reading.dateBasis === "reporting_cutoff" && reading.measuredAt !== reading.reportingPeriod.through ||
      !hasDate(reading.evidence.date, reading.reportingPeriod.from) || !hasDate(reading.evidence.date, reading.reportingPeriod.through)) return false;
  } else if (reading.dateBasis === "reporting_cutoff") return false;
  const groups = [...Object.values(reading.evidence), reading.attribution.evidence];
  return groups.every(citations => citationsValid(citations, reading, input)) && hasValue(reading.evidence.value, reading.readyPercent) &&
    hasDate(reading.evidence.date, reading.measuredAt) && hasLabel(reading.evidence.metric, reading.metricLabel) &&
    hasLabel(reading.evidence.metric, reading.denominatorLabel) && hasLabel(reading.evidence.object, reading.objectLabel) &&
    (reading.extent !== "part_set" || hasLabel(reading.evidence.object, reading.partLabel!)) &&
    hasLabel(reading.attribution.evidence, reading.attribution.label);
}

function explicitComparison(input: VerifiedProgressInput, claimed: ProgressReading, observed: ProgressReading): boolean {
  const comparison = input.comparison;
  if (!comparison || comparison.kind !== "explicit_inspection_comparison" || !comparison.basis.trim() ||
    !citationsValid(comparison.evidence, observed, input) || !hasLabel(comparison.evidence, comparison.basis)) return false;
  const text = comparison.evidence.map(citationText).join("\n");
  // The citation must actually contrast an attributed claim with an independent inspection, not a caller's assertion of comparability.
  return /застройщик|девелопер|уполномоченн|құрылыс\s+салушы/iu.test(text) &&
    /фактическ|провер(?:к|ен)|обследован|инспекци|независим|на\s+деле|нақты/iu.test(text) &&
    hasValue(comparison.evidence, claimed.readyPercent) && hasValue(comparison.evidence, observed.readyPercent) &&
    hasDate(comparison.evidence, claimed.measuredAt) && hasDate(comparison.evidence, observed.measuredAt);
}

function comparableTime(claimed: ProgressReading, observed: ProgressReading, documented: boolean): boolean {
  if (documented) return true;
  // A named month alone does not establish that two percentages share a cutoff or inspection day.
  if (claimed.measuredAt === observed.measuredAt && /^\d{4}-\d{2}-\d{2}(?:T|$)/u.test(claimed.measuredAt)) return true;
  return Boolean(claimed.reportingPeriod && observed.reportingPeriod && claimed.dateBasis === "reporting_cutoff" && observed.dateBasis === "reporting_cutoff" &&
    claimed.reportingPeriod.from === observed.reportingPeriod.from && claimed.reportingPeriod.through === observed.reportingPeriod.through);
}

/** Unknown or incomparable inputs yield no factor, never a finding of safety. One exact scope yields at most one R5. */
export function deriveVerifiedProgressFactors(input: VerifiedProgressInput): VerifiedRiskFact[] {
  const { claimed, observed } = input;
  if (!input.bindingVerified || !input.scope.projectId || !claimed || !observed ||
    !readingValid(claimed, "developer_statement", input) || !readingValid(observed, "independent_measurement", input) ||
    claimed.extent !== observed.extent || claimed.metricKind !== observed.metricKind ||
    claimed.measurementBasisId !== observed.measurementBasisId || normalized(claimed.denominatorLabel) !== normalized(observed.denominatorLabel) ||
    ["financial_utilization", "work_section"].includes(claimed.metricKind) ||
    normalized(claimed.attribution.label) === normalized(observed.attribution.label)) return [];
  const documented = explicitComparison(input, claimed, observed);
  if (claimed.metricKind === "unspecified_readiness" && !documented || !comparableTime(claimed, observed, documented)) return [];
  for (const other of input.otherReadings ?? []) {
    const selected = other.attribution.role === "developer_statement" ? claimed : observed;
    if (other === selected || other.extent !== selected.extent || other.metricKind !== selected.metricKind ||
      other.measurementBasisId !== selected.measurementBasisId || normalized(other.denominatorLabel) !== normalized(selected.denominatorLabel) ||
      !readingValid(other, selected.attribution.role, input)) continue;
    const later = dateRange(other.measuredAt)!;
    const prior = dateRange(selected.measuredAt)!;
    if (later[0] > prior[1] || later[0] === prior[0] && later[1] === prior[1] && other.readyPercent !== selected.readyPercent) return [];
  }
  const gap = Math.abs(claimed.readyPercent - observed.readyPercent);
  if (gap < 20) return [];
  const evidence = [...Object.values(claimed.evidence).flat(), ...claimed.attribution.evidence, ...Object.values(observed.evidence).flat(), ...observed.attribution.evidence,
    ...(documented ? input.comparison!.evidence : [])];
  const unique = [...new Map(evidence.map(citation => [`${citation.evidenceId}:${citation.sourceVersionId}:${citation.start}:${citation.end}`, citation])).values()];
  const comparisonBasis = documented ? input.comparison!.basis : `${claimed.metricLabel}; ${claimed.denominatorLabel}; одинаковый подтвержденный объект и состав частей, общая дата измерения или отчетный период`;
  return [{ factor: "R5", state: "confirmed", criterion: RISK_CRITERIA.R5, verifiedBy: "deterministic", scope: input.scope, evidence: unique,
    explanation: `По одному подтвержденному объекту и составу частей заявлено ${claimed.readyPercent}% (${claimed.measuredAt}), независимо измерено ${observed.readyPercent}% (${observed.measuredAt}). Абсолютное расхождение ${gap} п.п.; ${comparisonBasis}. Это признак для проверки, не вывод о нарушении.`,
    details: { advertisedReadyPercent: claimed.readyPercent, observedReadyPercent: observed.readyPercent, advertisedAt: claimed.measuredAt, observedAt: observed.measuredAt,
      comparable: true, comparisonBasis, measurementBasisId: claimed.measurementBasisId, metricKind: claimed.metricKind,
      sourceVersionIds: [...new Set([claimed.sourceVersionId, observed.sourceVersionId])], verificationMethod: "documented_readiness_pair_v1" } }];
}
