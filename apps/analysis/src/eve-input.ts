import { MAX_ARTICLE_QUOTATION_CHARACTERS, redactSensitiveText } from '../../../packages/analysis-contracts/src/index.js';
import type { AnalysisRequest, AnalysisScope, EvidenceCitation, PreparedAnalysis, SourceFact } from '../../../packages/analysis-contracts/src/index.js';
import { articleReadingReference, createStoredEvidenceReader, evidenceReference } from './evidence-references.js';

type WireEvidence = string | { redactedText: string; citation: null };
type WireFactGroup = Omit<SourceFact, 'key' | 'value' | 'unit' | 'scale' | 'evidence' | 'scope'> & {
  scope: string;
  facts: (Pick<SourceFact, 'key' | 'value' | 'unit' | 'scale'> & { evidence: WireEvidence[] })[];
};

// The same bounded text window as read_material; never split a surrogate pair or CRLF.
const MAX_EVIDENCE_ANCHOR_CHARACTERS = 12_000;
function* evidenceAnchorLines(citation: Pick<EvidenceCitation, 'quote' | 'start' | 'end'>) {
  for (const line of citation.quote.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    for (let from = 0; from < line[0].length;) {
      let to = Math.min(line[0].length, from + MAX_EVIDENCE_ANCHOR_CHARACTERS);
      const previous = line[0].charCodeAt(to - 1);
      const next = line[0].charCodeAt(to);
      if ((previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) || (previous === 13 && next === 10)) to--;
      const start = citation.start + line.index + from;
      yield { quote: line[0].slice(from, to), start, end: citation.start + line.index + to };
      from = to;
    }
  }
}

/** Model-only compaction; the immutable prepared context is never rewritten. */
export function buildAnalysisInput(request: AnalysisRequest, prepared: PreparedAnalysis) {
  const { context } = prepared;
  const scopes: Record<string, AnalysisScope> = {};
  const scopeKeys = new Map<string, string>();
  const scopeReference = (scope: AnalysisScope) => {
    const key = JSON.stringify(scope);
    let reference = scopeKeys.get(key);
    if (!reference) {
      reference = `scope-${scopeKeys.size}`;
      scopeKeys.set(key, reference);
      scopes[reference] = scope;
    }
    return reference;
  };
  const sources = new Map(context.sourceVersions.map(source => [source.id, source]));
  const verifiedSources = new Set(context.sourceVersions.filter(source => source.identityStatus === 'verified').map(source => source.id));
  const citableEvidence = context.evidence.filter(fragment => verifiedSources.has(fragment.sourceVersionId));
  const readStoredEvidence = createStoredEvidenceReader(citableEvidence, context.scope.companyBins);
  const fragments = new Map(citableEvidence.map(fragment => [fragment.id, fragment]));
  const evidenceOriginals: Record<string, Omit<typeof citableEvidence[number], 'id' | 'text'> & { evidenceId: string; referencePrefix: string; totalCharacters: number; referenceCoordinates: string }> = {};
  const prefixes = new Map(citableEvidence.map((fragment, index) => {
    const alias = `e${index}`;
    const { id: evidenceId, text, ...metadata } = fragment;
    evidenceOriginals[alias] = { ...metadata, evidenceId,
      referencePrefix: evidenceReference({ evidenceId, sourceVersionId: fragment.sourceVersionId, quote: '', start: 0, end: 1 }).slice(0, -4),
      totalCharacters: text.length,
      referenceCoordinates: 'ev/eN start:end index this public fragment only; end must not exceed totalCharacters' };
    return [fragment.id, alias];
  }));
  const technicalIds = new Set([...verifiedSources, ...fragments.keys(), ...prefixes.values()]);
  for (const original of Object.values(evidenceOriginals)) {
    for (const identity of [original.evidenceId, original.materialId, original.sourceVersionId, original.extractionVersion, original.referencePrefix]) technicalIds.add(identity);
  }
  for (const reading of context.readingContexts) if (reading.quotationPolicy && verifiedSources.has(reading.sourceVersionId)) technicalIds.add(articleReadingReference(reading));
  const selectedSpans = new Map<string, Map<string, Pick<EvidenceCitation, 'start' | 'end'>>>();
  const evidenceText: Record<string, string> = {};
  // Only already-validated public spans enter this dictionary or bypass prose redaction.
  const wireCitation = (citation: EvidenceCitation) => {
    const prefix = prefixes.get(citation.evidenceId)!;
    const span = `${citation.start}:${citation.end}`;
    const spans = selectedSpans.get(prefix) ?? new Map();
    spans.set(span, { start: citation.start, end: citation.end });
    selectedSpans.set(prefix, spans);
    const reference = `${prefix}:${span}`;
    technicalIds.add(reference);
    technicalIds.add(citation.quote);
    return reference;
  };
  const wireCitations = (citation: EvidenceCitation): WireEvidence[] => readStoredEvidence(citation, sources.get(citation.sourceVersionId)?.kind === 'news' ? MAX_ARTICLE_QUOTATION_CHARACTERS : undefined)
    .map(line => line.citation ? wireCitation(line.citation) : line);
  const wireReport = (report: PreparedAnalysis['context']['materialReports'][number]) => {
    const scope = report.scope;
    const scopeKey = JSON.stringify(scope);
    return {
      subject: report.subject, scope: scope ? scopeReference(scope) : undefined,
      findings: report.findings.map(({ subject, scope: findingScope, legal, evidence, ...finding }) => ({
        ...finding,
        ...(subject.type !== report.subject.type || subject.id !== report.subject.id ? { subject } : {}),
        ...(JSON.stringify(findingScope) !== scopeKey ? { scope: scopeReference(findingScope) } : {}),
        ...(legal.length ? { legal } : {}),
        evidence: evidence.flatMap(wireCitations),
      })),
    };
  };
  const sourceFactGroups = new Map<string, WireFactGroup>();
  for (const { key, value, unit, scale, evidence, ...lineage } of context.sourceFacts ?? []) {
    for (const identity of [lineage.sourceId, lineage.materialId, lineage.materialVersionId, lineage.sourceVersionId, lineage.extractionVersion, value]) technicalIds.add(identity);
    const groupKey = JSON.stringify(lineage);
    let group = sourceFactGroups.get(groupKey);
    if (!group) {
      group = { ...lineage, scope: scopeReference(lineage.scope), facts: [] };
      sourceFactGroups.set(groupKey, group);
    }
    group.facts.push({ key, value, unit, scale, evidence: evidence.flatMap(wireCitations) });
  }
  const excerpts = prepared.excerpts.map(fragment => {
    const original = fragments.get(fragment.id);
    if (!original || original.sourceVersionId !== fragment.sourceVersionId) throw new Error('Prepared excerpt has no immutable public evidence fragment');
    const end = fragment.text.length;
    const citation = { evidenceId: original.id, sourceVersionId: original.sourceVersionId, quote: original.text.slice(0, end), start: 0, end };
    const referencePrefix = prefixes.get(fragment.id)!;
    return {
      evidence: referencePrefix, start: 0, end, truncated: end < original.text.length,
      lines: /\S/u.test(citation.quote) ? readStoredEvidence(citation, sources.get(fragment.sourceVersionId)?.kind === 'news' ? MAX_ARTICLE_QUOTATION_CHARACTERS : undefined)
        .flatMap((line): WireEvidence[] => {
          if (!line.citation) return [line];
          const citation = line.citation;
          return Array.from(evidenceAnchorLines(citation), span => wireCitation({ ...citation, ...span }));
        }) : [],
    };
  });
  const previousSourceIds = new Set(context.previousReport?.source_versions ?? []);
  const comparePrevious = previousSourceIds.size > 0 && (previousSourceIds.size !== request.sourceVersionIds.length
    || request.sourceVersionIds.some(id => !previousSourceIds.has(id)));
  const envelope = {
    operation: 'semantic_analysis_of_preparsed_data',
    subject: request.subject, scope: scopeReference(context.scope), scopes,
    projects: context.projects,
    // Machine identity allowlists stay in the snapshot and publication validator, not in model prose.
    sourceVersions: context.sourceVersions.map(({ contentHash: _contentHash, mediaType: _mediaType, subjects: _subjects, scope, ...source }, index) => ({ ...source, reference: `s${index}`, scope: scopeReference(scope) })),
    materials: context.materials.map(({ sourceVersionIds: _sourceVersionIds, ...material }) => material),
    privateReadingContexts: prepared.readingContexts.map(completeReading => {
      const { text, ...reading } = completeReading;
      // Some saved readings are exactly the public projection, not a different original.
      // Retain the capture metadata and point to the already-delivered text in that case.
      const excerpt = prepared.excerpts.find(fragment => fragment.sourceVersionId === reading.sourceVersionId
        && fragment.materialId === reading.materialId && fragment.text.length >= text.length
        && fragments.get(fragment.id)?.text.slice(0, text.length) === text);
      return { ...reading, publication: 'not_permitted',
        totalCharacters: context.readingContexts.find(original => original.materialVersionId === reading.materialVersionId)?.text.length ?? text.length,
        referenceCoordinates: 'Private-reading totalCharacters is not an ev/eN coordinate limit; ev/eN spans index evidenceOriginals only',
        quotationSelection: reading.quotationPolicy ? { readingReference: articleReadingReference(completeReading), ...reading.quotationPolicy } : undefined,
        ...(text.length && excerpt ? { textFromEvidence: { evidence: prefixes.get(excerpt.id), start: 0, end: text.length } } : { text }),
      };
    }),
    facts: prepared.facts.map(fact => ({ ...fact, evidence: wireCitations(fact.evidence) })),
    excerpts, relevantLaw: prepared.relevantLaw,
    // Every value survives; exact capture lineage, scope and group are inherited once per group.
    sourceFacts: [...sourceFactGroups.values()],
    materialReports: request.subject.type === 'material' ? [] : context.materialReports.map(wireReport),
    // Comparison retains every finding, but old quotations cannot become fresh evidence.
    previousReport: comparePrevious && context.previousReport ? {
      summary: context.previousReport.summary,
      findings: context.previousReport.findings.map(({ evidence: _evidence, legal: _legal, ...finding }) => ({ ...finding, scope: scopeReference(finding.scope) })),
      generated_at: context.previousReport.generated_at,
    } : null,
    // Full original metadata and canonical tool prefixes remain explicit once per fragment.
    evidenceOriginals, evidenceText,
    observationCutoffAt: context.observationCutoffAt,
    processingNotes: prepared.warnings,
    extractionFallback: prepared.extractionFallback,
  };
  for (const [prefix, spans] of selectedSpans) {
    const merged: { start: number; end: number }[] = [];
    for (const span of [...spans.values()].sort((left, right) => left.start - right.start || right.end - left.end)) {
      const previous = merged.at(-1);
      if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
      else merged.push({ ...span });
    }
    const original = fragments.get(evidenceOriginals[prefix]!.evidenceId)!;
    for (const { start, end } of merged) {
      for (const span of evidenceAnchorLines({ quote: original.text.slice(start, end), start, end })) {
        technicalIds.add(span.quote);
        evidenceText[`${prefix}:${span.start}:${span.end}`] = span.quote;
      }
    }
  }
  return JSON.stringify(envelope, (_key, value: unknown) => typeof value === 'string' && !technicalIds.has(value)
    ? redactSensitiveText(value, context.scope.companyBins) : value);
}
