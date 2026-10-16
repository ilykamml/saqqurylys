import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { deriveVerifiedProgressFactors, type ProgressReading } from '../../analysis-contracts/src/progress-factors.js';
import { dateRange } from '../../analysis-contracts/src/validation.js';
import type { EvidenceCitation, EvidenceFragment, SourceVersionInput, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import type { ProgressMeasurementCandidate } from '../../connectors/src/progress-facts.js';
import type { Provenance } from '../../connectors/src/types.js';
import type { Material, MaterialVersion } from '../../domain/src/index.js';

const provenanceSchema = z.object({ sourceUrl: z.string().url(), locator: z.string().min(1), quote: z.string().min(1),
  page: z.number().int().positive().optional(), bounds: z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]).optional() }).strict();
const proofsSchema = z.array(provenanceSchema).min(1);
const measurementsSchema = z.array(z.object({
  id: z.string().min(1), role: z.enum(['developer_statement', 'independent_measurement', 'unattributed_statement']),
  readyPercent: z.number().finite().min(0).max(100),
  metricKind: z.enum(['overall_physical_readiness', 'cumulative_smr', 'cumulative_smr_and_other', 'unspecified_readiness', 'work_section', 'financial_utilization']),
  measurementBasisId: z.string().min(1), metricLabel: z.string().min(1), denominatorLabel: z.string().min(1),
  measuredAt: z.string().min(1), datePrecision: z.enum(['day', 'month']), dateBasis: z.enum(['explicit_measurement', 'reporting_cutoff']),
  reportingPeriod: z.object({ from: z.string().min(1), through: z.string().min(1) }).strict().optional(),
  objectLabel: z.string().min(1), partLabel: z.string().min(1).nullable(), extent: z.enum(['whole_project', 'part_set', 'unqualified']), attributionLabel: z.string().min(1),
  provenance: z.object({ value: proofsSchema, date: proofsSchema, metric: proofsSchema, object: proofsSchema, attribution: proofsSchema }).strict(),
  comparison: z.object({ id: z.string().min(1), basis: z.string().min(1), provenance: proofsSchema }).strict().optional(),
}).strict());

type SelectedProgressSource = { material: Material; version: MaterialVersion; source: SourceVersionInput };
interface AdmittedProgress { reading: ProgressReading; measurement: ProgressMeasurementCandidate; selected: SelectedProgressSource; comparisonEvidence: EvidenceCitation[] }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const normalized = (value: string) => value.normalize('NFKC').replace(/ё/giu, 'е').replace(/\s+/gu, ' ').trim().toLowerCase();
const sameSet = (left: readonly string[], right: readonly string[]) => left.length === right.length && new Set(left).size === left.length && new Set(right).size === right.length && left.every(value => right.includes(value));

function admittedMeasurements(selected: SelectedProgressSource, evidence: readonly EvidenceFragment[], cutoff: string): AdmittedProgress[] {
  const { material, version, source } = selected;
  const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
  const metadata = version.metadata;
  const projection = metadata?.publicProjection;
  if (links.length !== 1 || material.rights !== 'public' || source.identityStatus !== 'verified' || !source.sourceUrl ||
    source.materialId !== material.id || source.id !== version.sourceVersionId || source.scope.projectId !== links[0]!.subject.id ||
    !sameSet(source.scope.partIds, links[0]!.partIds) || !sameSet(source.subjects.filter(subject => subject.type === 'project').map(subject => subject.id), [links[0]!.subject.id]) ||
    !['ready', 'partial'].includes(version.extractionStatus) || !['ready', 'partial'].includes(source.extractionStatus) ||
    !material.versions.some(candidate => candidate.id === version.id && candidate.sourceVersionId === version.sourceVersionId && candidate.extractionVersion === version.extractionVersion && candidate.text === version.text) ||
    metadata?.publicFactsPermitted !== true || !object(projection) || projection.kind !== 'facts' || projection.sourceUrl !== source.sourceUrl ||
    typeof projection.text !== 'string' || projection.text !== version.text || typeof projection.basis !== 'string' || !projection.basis.trim()) return [];
  let document: unknown;
  try { document = JSON.parse(projection.text); } catch { return []; }
  if (!object(document) || document.sourceUrl !== source.sourceUrl || !measurementsSchema.safeParse(document.progressMeasurements).success ||
    !isDeepStrictEqual(metadata.progressMeasurements, document.progressMeasurements)) return [];
  const measurements = document.progressMeasurements as ProgressMeasurementCandidate[];
  if (new Set(measurements.map(measurement => measurement.id)).size !== measurements.length) return [];
  const fragment = evidence.find(candidate => candidate.materialId === material.id && candidate.sourceVersionId === source.id &&
    candidate.extractionVersion === version.extractionVersion && candidate.text === version.text && candidate.origin !== 'article_quotation' &&
    version.fragments.some(original => original.public && original.origin !== 'article_quotation' && original.id === candidate.id &&
      original.materialId === candidate.materialId && original.sourceVersionId === candidate.sourceVersionId && original.extractionVersion === candidate.extractionVersion &&
      original.locator === candidate.locator && original.page === (candidate.page ?? null) && original.text === candidate.text));
  const cutoffRange = dateRange(cutoff);
  if (!fragment || !cutoffRange) return [];
  for (const at of [source.fetchedAt, source.issuedAt, source.publishedAt]) {
    if (at !== null && (!dateRange(at) || dateRange(at)![1] > cutoffRange[1])) return [];
  }
  const fetchedRange = dateRange(source.fetchedAt);
  if (!fetchedRange) return [];
  const admitted: AdmittedProgress[] = [];
  for (const measurement of measurements) {
    const measuredRange = dateRange(measurement.measuredAt);
    if (measurement.role === 'unattributed_statement' || measurement.extent === 'unqualified' ||
      measurement.extent === 'whole_project' && source.scope.partIds.length !== 0 ||
      measurement.extent === 'part_set' && (!source.scope.partIds.length || !measurement.partLabel) ||
      !measuredRange || measuredRange[1] > cutoffRange[1] || measuredRange[0] > fetchedRange[1] ||
      measurement.datePrecision === 'day' && !/^\d{4}-\d{2}-\d{2}$/u.test(measurement.measuredAt) ||
      measurement.datePrecision === 'month' && !/^\d{4}-\d{2}$/u.test(measurement.measuredAt)) continue;
    const proofs = [...Object.values(measurement.provenance).flat(), ...(measurement.comparison?.provenance ?? [])];
    if (proofs.some(proof => proof.sourceUrl !== source.sourceUrl)) continue;
    const rendered = JSON.stringify(measurement);
    const start = fragment.text.indexOf(rendered);
    const boundary = rendered.indexOf(',"provenance":');
    if (start < 0 || start !== fragment.text.lastIndexOf(rendered) || boundary < 0) continue;
    const header = rendered.slice(0, boundary);
    // The header identifies this measurement, not a similarly named scalar in another row or original quote.
    if (fragment.text.indexOf(header) !== start || fragment.text.lastIndexOf(header) !== start ||
      !['id', 'role', 'readyPercent', 'metricKind', 'measurementBasisId', 'metricLabel', 'denominatorLabel', 'measuredAt', 'dateBasis', 'objectLabel', 'partLabel', 'extent', 'attributionLabel']
        .every(key => header.includes(`${JSON.stringify(key)}:`))) continue;
    const citation = (quote: string, relativeStart: number): EvidenceCitation => ({ evidenceId: fragment.id, sourceVersionId: source.id,
      quote, start: start + relativeStart, end: start + relativeStart + quote.length });
    const sourceQuote = (proof: Provenance): EvidenceCitation | null => {
      const serialized = JSON.stringify(proof);
      const proofStart = rendered.indexOf(serialized);
      const quoteToken = JSON.stringify(proof.quote);
      const quoteStart = serialized.indexOf(`"quote":${quoteToken}`);
      if (proofStart < 0 || quoteStart < 0 || !proof.quote) return null;
      return citation(quoteToken, proofStart + quoteStart + '"quote":'.length);
    };
    const group = (items: readonly Provenance[]): EvidenceCitation[] => items.flatMap(proof => {
      const exact = sourceQuote(proof);
      return exact ? [exact] : [];
    });
    const reading: ProgressReading = { materialId: material.id, sourceVersionId: source.id, extractionVersion: version.extractionVersion,
      scope: { projectId: source.scope.projectId, partIds: [...source.scope.partIds], companyBins: [] }, extent: measurement.extent, objectLabel: measurement.objectLabel, partLabel: measurement.partLabel,
      readyPercent: measurement.readyPercent, metricKind: measurement.metricKind, measurementBasisId: measurement.measurementBasisId,
      metricLabel: measurement.metricLabel, denominatorLabel: measurement.denominatorLabel, measuredAt: measurement.measuredAt, dateBasis: measurement.dateBasis,
      ...(measurement.reportingPeriod ? { reportingPeriod: measurement.reportingPeriod } : {}),
      attribution: { role: measurement.role, label: measurement.attributionLabel, evidence: group(measurement.provenance.attribution) },
      evidence: { value: group(measurement.provenance.value), date: group(measurement.provenance.date), metric: group(measurement.provenance.metric),
        object: [citation(header, 0), ...group(measurement.provenance.object)] } };
    const comparisonEvidence = group(measurement.comparison?.provenance ?? []);
    admitted.push({ reading, measurement, selected, comparisonEvidence });
  }
  return admitted;
}

function groupKey({ reading }: AdmittedProgress): string {
  return JSON.stringify([reading.scope.projectId, [...reading.scope.partIds].sort(), [...reading.scope.companyBins].sort(), reading.extent,
    reading.metricKind, reading.measurementBasisId, normalized(reading.denominatorLabel)]);
}

/** A month and an overlapping day are not ordered by invented precision. Conflicting latest measurements remain unknown. */
function latest(readings: readonly AdmittedProgress[], role: ProgressReading['attribution']['role']): AdmittedProgress[] {
  const own = readings.filter(item => item.reading.attribution.role === role);
  const maximal = own.filter(item => !own.some(other => dateRange(other.reading.measuredAt)![0] > dateRange(item.reading.measuredAt)![1]));
  if (new Set(maximal.map(item => JSON.stringify([item.reading.measuredAt, item.reading.readyPercent, item.reading.reportingPeriod ?? null]))).size > 1) return [];
  return maximal;
}

function comparisonPair(claimed: AdmittedProgress, observed: AdmittedProgress): boolean {
  const left = claimed.measurement.comparison;
  const right = observed.measurement.comparison;
  return Boolean(left && right && left.id === right.id && left.basis === right.basis && claimed.reading.materialId === observed.reading.materialId &&
    claimed.reading.sourceVersionId === observed.reading.sourceVersionId && claimed.reading.extractionVersion === observed.reading.extractionVersion);
}

function measurementLineage(item: AdmittedProgress): Record<string, unknown> {
  const { measurement, selected } = item;
  return { id: measurement.id, role: measurement.role, materialId: selected.material.id, materialVersionId: selected.version.id,
    sourceVersionId: selected.source.id, extractionVersion: selected.version.extractionVersion, rawHash: selected.version.rawHash,
    sourceUrl: selected.source.sourceUrl, sourceScope: selected.source.scope, measuredAt: measurement.measuredAt, extent: measurement.extent, objectLabel: measurement.objectLabel,
    partLabel: measurement.partLabel, ...(measurement.reportingPeriod ? { reportingPeriod: measurement.reportingPeriod } : {}),
    provenance: measurement.provenance, ...(measurement.comparison ? { comparison: measurement.comparison } : {}) };
}

/** Pure selected-snapshot derivation: no state lookup, no persisted-factor mutation, no historical largest-gap selection. */
export function deriveSelectedProgressFactors(input: { selected: { material: Material; version: MaterialVersion; source: SourceVersionInput }[];
  evidence: EvidenceFragment[]; observationCutoffAt: string }): VerifiedRiskFact[] {
  const groups = new Map<string, AdmittedProgress[]>();
  for (const selected of input.selected) {
    for (const item of admittedMeasurements(selected, input.evidence, input.observationCutoffAt)) {
      const key = groupKey(item);
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    }
  }
  const factors: VerifiedRiskFact[] = [];
  for (const items of groups.values()) {
    const claims = latest(items, 'developer_statement');
    const observations = latest(items, 'independent_measurement');
    if (!claims.length || !observations.length) continue;
    const pairedClaim = claims.find(claim => observations.some(observed => comparisonPair(claim, observed)));
    const claimed = pairedClaim ?? claims[0]!;
    const observed = observations.find(item => comparisonPair(claimed, item)) ?? observations[0]!;
    const documented = comparisonPair(claimed, observed);
    const verified = deriveVerifiedProgressFactors({ scope: claimed.reading.scope, bindingVerified: true,
      claimed: claimed.reading, observed: observed.reading, sourceVersions: input.selected.map(selected => selected.source), fragments: input.evidence,
      observationCutoffAt: input.observationCutoffAt, otherReadings: items.map(item => item.reading),
      ...(documented ? { comparison: { kind: 'explicit_inspection_comparison' as const, basis: observed.measurement.comparison!.basis, evidence: observed.comparisonEvidence } } : {}) });
    for (const fact of verified) factors.push({ ...fact, details: { ...fact.details, progressMeasurements: [measurementLineage(claimed), measurementLineage(observed)] } });
  }
  return factors;
}
