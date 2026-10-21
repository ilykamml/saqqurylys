import {
  deriveNativeApartmentSaleOffer,
  deriveVerifiedOfferFactors,
  scoreRisk,
  validateEvidenceCitation,
  type AnalysisScope,
  type EvidenceCitation,
  type EvidenceFragment,
  type MaterialDigest,
  type MaterialTextInput,
  type RiskAssessment,
  type RiskFactorId,
  type VerifiedRiskFact,
} from "../../../packages/analysis-contracts/src/index.js";
import { canonicalUrl } from "../../../packages/connectors/src/hash.js";

export type MicroMaterialEvidence = {
  ref: string;
  materialId: string;
  sourceVersionId: string;
  extractionVersion: string;
  text: string;
  locator: string;
  sourceUrl: string;
  kind: "prose" | "source_fields";
};

export type MicroMaterialRiskBinding = {
  /** Host-established physical-object binding; never derived from the model digest. */
  verified: boolean;
  materialKind: string;
  projectStage: string;
  scope: AnalysisScope;
  projectStageEvidence?: readonly { sourceUrl: string; locator: string; quote?: string }[];
  /** Host-generated refs whose statements were rejected by validated scope checks. */
  scopeExcludedReferences?: readonly string[];
  nativeListing?: {
    materialId: string;
    materialVersionId: string;
    materialUrl: string;
    selectedSourceUrl: string;
    nativeSale: unknown;
    listing: { sourceUrl: string; provenance: readonly unknown[] };
  };
};

export type MicroMaterialRiskResult = {
  inputKey: string;
  factors: VerifiedRiskFact[];
  /** A source-grounded advertisement R3 candidate, pending a separate verified stage binding. */
  advertisementR3Candidate?: VerifiedRiskFact;
  /** Host-established stage and its exact source citation; never derived from a model digest. */
  boundProjectStage?: { scope: AnalysisScope; projectStage: string; evidence: EvidenceCitation[] };
  states: Record<RiskFactorId, "confirmed" | "unknown">;
  assessment: RiskAssessment | null;
};

const factorIds: readonly RiskFactorId[] = ["R1", "R2", "R3", "R4", "R5", "R6"];

function scopeMatchesInput(scope: AnalysisScope, input: MaterialTextInput): boolean {
  const source = input.object.scope;
  return scope.projectId !== null && scope.projectId === source.projectId
    && scope.partIds.every((part) => source.partIds.includes(part))
    && scope.companyBins.every((bin) => source.companyBins.includes(bin));
}

/** Applies existing deterministic rules; null digest binds only host-established stage, never offer/category factors. */
export function evaluateMicroMaterialRisk(args: {
  input: MaterialTextInput;
  digest: MaterialDigest | null;
  evidence: readonly MicroMaterialEvidence[];
  binding: MicroMaterialRiskBinding;
}): MicroMaterialRiskResult {
  const { input, digest, evidence, binding } = args;
  if (digest && digest.inputKey !== input.key) throw new Error("MICRO_RISK_INPUT: digest belongs to another material version");
  const segments = new Map(input.segments.map((segment) => [segment.ref, segment]));
  const evidenceByRef = new Map<string, MicroMaterialEvidence>();
  for (const item of evidence) {
    if (!segments.has(item.ref) || evidenceByRef.has(item.ref)) throw new Error("MICRO_RISK_EVIDENCE: evidence refs must uniquely match input segments");
    const segment = segments.get(item.ref)!;
    if (item.text !== segment.text || item.kind !== segment.kind) {
      throw new Error("MICRO_RISK_EVIDENCE: evidence text and provenance kind must exactly match the input segment");
    }
    if (!item.materialId || !item.sourceVersionId || !item.extractionVersion || !item.locator || !item.text) {
      throw new Error("MICRO_RISK_EVIDENCE: exact source provenance is required");
    }
    evidenceByRef.set(item.ref, item);
  }
  for (const segment of input.segments) {
    if (segment.kind === "prose" && !evidenceByRef.has(segment.ref)) {
      throw new Error(`MICRO_RISK_EVIDENCE: missing exact source mapping for ${segment.ref}`);
    }
  }
  const excludedReferences = new Set(binding.scopeExcludedReferences ?? []);
  for (const ref of excludedReferences) {
    if (!segments.has(ref)) throw new Error(`MICRO_RISK_SCOPE: unknown excluded segment reference ${ref}`);
  }

  const fragments: EvidenceFragment[] = input.segments.flatMap((segment) => {
    if (excludedReferences.has(segment.ref)) return [];
    const source = evidenceByRef.get(segment.ref)!;
    // Generated field labels are not publisher quotations and cannot establish text rules.
    if (segment.kind !== "prose") return [];
    return [{ id: segment.ref, materialId: source.materialId, sourceVersionId: source.sourceVersionId,
      text: source.text, locator: source.locator, extractionVersion: source.extractionVersion }];
  });
  const stageCitationFragments: EvidenceFragment[] = [...fragments, ...input.segments.flatMap((segment) => {
    if (segment.kind !== "source_fields" || excludedReferences.has(segment.ref)) return [];
    const source = evidenceByRef.get(segment.ref);
    return source ? [{ id: segment.ref, materialId: source.materialId, sourceVersionId: source.sourceVersionId,
      text: source.text, locator: source.locator, extractionVersion: source.extractionVersion }] : [];
  })];
  // Host-native stage does not depend on successful prose synthesis. A later unrelated digest retains its veto.
  const canBindStage = digest?.status !== "unrelated" && binding.verified && scopeMatchesInput(binding.scope, input);
  const canApply = digest !== null && canBindStage;
  const uncommissionedStage = ["construction", "paused", "not_commissioned"].includes(binding.projectStage);
  const literalCandidates = canApply ? deriveVerifiedOfferFactors({
    materialKind: binding.materialKind,
    projectStage: binding.projectStage,
    bindingVerified: true,
    scope: binding.scope,
    fragments,
  }) : [];
  const advertisementR3Candidate = canApply && digest?.category === "advertising" && binding.projectStage === "unknown"
    ? deriveVerifiedOfferFactors({
      materialKind: "advertisement",
      projectStage: "construction",
      bindingVerified: true,
      scope: binding.scope,
      fragments,
    }).find((fact) => fact.factor === "R3")
    : undefined;
  const boundProjectStageEvidence = canBindStage ? (binding.projectStageEvidence ?? []).flatMap((source) => {
    const quote = source.quote;
    if (!quote) return [];
    const fragment = stageCitationFragments.find((item) => {
      const provenance = evidenceByRef.get(item.id);
      if (!provenance || !item.text.includes(quote)) return false;
      if (provenance.locator === source.locator) return true;
      try {
        return canonicalUrl(provenance.sourceUrl) === canonicalUrl(source.sourceUrl);
      } catch {
        return false;
      }
    });
    if (!fragment) return [];
    const start = fragment.text.indexOf(quote);
    return [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start, end: start + quote.length }];
  }).filter((citation, index, all) => validateEvidenceCitation(citation, stageCitationFragments) === null
    && all.findIndex((other) => other.evidenceId === citation.evidenceId && other.start === citation.start) === index) : [];
  const boundProjectStage = canBindStage && binding.projectStage !== "unknown"
    ? { scope: binding.scope, projectStage: binding.projectStage, evidence: boundProjectStageEvidence }
    : undefined;
  let nativeSale: VerifiedRiskFact | undefined;
  if (canApply && uncommissionedStage && binding.nativeListing) {
    const selected = binding.nativeListing;
    let sourceUrlMatches = false;
    try {
      sourceUrlMatches = canonicalUrl(selected.listing.sourceUrl) === canonicalUrl(selected.selectedSourceUrl);
    } catch {
      // Malformed source URLs cannot establish a native listing.
    }
    nativeSale = deriveNativeApartmentSaleOffer({
      uncommissionedScope: true,
      materialId: selected.materialId,
      materialVersionId: selected.materialVersionId,
      materialUrl: selected.materialUrl,
      selectedSourceUrl: selected.selectedSourceUrl,
      sourceUrlMatches,
      nativeSale: selected.nativeSale,
      listing: selected.listing,
      scope: binding.scope,
      fragments,
    });
  }
  // Reuse literal payment extraction for project catalogs without granting advertisement-only R3.
  const projectPaymentCandidates = canApply && binding.materialKind === "project"
    ? deriveVerifiedOfferFactors({
      materialKind: "advertisement",
      projectStage: "unknown",
      bindingVerified: true,
      scope: binding.scope,
      fragments,
    }).filter((fact) => fact.factor === "R2")
    : [];
  const offerCandidates = [...literalCandidates, ...projectPaymentCandidates];
  const candidates = offerCandidates.some((fact) => fact.factor === "R2") || !nativeSale
    ? offerCandidates : [...offerCandidates, nativeSale];
  const factors = candidates
    .filter((fact) => (fact.factor !== "R2" || uncommissionedStage)
      && (fact.factor !== "R3" || Boolean(boundProjectStage?.evidence.length)))
    .filter((fact) => fact.state === "confirmed" && fact.verifiedBy === "deterministic"
      && fact.scope.projectId === binding.scope.projectId
      && fact.scope.partIds.every((part) => binding.scope.partIds.includes(part))
      && fact.scope.companyBins.every((bin) => binding.scope.companyBins.includes(bin))
      && fact.evidence.length > 0
      && fact.evidence.every((citation) => validateEvidenceCitation(citation, fragments) === null));
  const states = Object.fromEntries(factorIds.map((factor) => [factor, "unknown" as const])) as Record<RiskFactorId, "confirmed" | "unknown">;
  for (const fact of factors) states[fact.factor] = "confirmed";
  return {
    inputKey: input.key,
    factors,
    ...(advertisementR3Candidate && advertisementR3Candidate.evidence.every((citation) => validateEvidenceCitation(citation, fragments) === null)
      ? { advertisementR3Candidate } : {}),
    ...(boundProjectStage ? { boundProjectStage } : {}),
    states,
    // An empty set means no validated determination, not a zero-risk score.
    assessment: factors.length ? scoreRisk(factors) : null,
  };
}
