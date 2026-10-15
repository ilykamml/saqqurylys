export const REPORT_SCHEMA_VERSION = "1.0" as const;
export const RULES_VERSION = "r1-r6-2026-10-15" as const;
export const ANALYSIS_VERSION = "evidence-1" as const;

export type Subject = { type: "material" | "project" | "company"; id: string };
export type AnalysisScope = { projectId: string | null; partIds: string[]; companyBins: string[] };
export type EvidenceFragment = {
  id: string;
  materialId: string;
  sourceVersionId: string;
  text: string;
  page?: number | null;
  locator: string;
  extractionVersion: string;
  bbox?: [number, number, number, number] | null;
};
/** Private source reading, never an evidence fragment or a publishable quotation. */
export type SourceReadingContext = {
  materialId: string;
  materialVersionId: string;
  sourceVersionId: string;
  extractionVersion: string;
  contentHash: string;
  sourceUrl: string | null;
  title: string;
  authors: string[];
  text: string;
};
export type EvidenceCitation = {
  evidenceId: string;
  sourceVersionId: string;
  quote: string;
  start: number;
  end: number;
};
export type SourceVersionInput = {
  id: string;
  materialId: string;
  contentHash: string;
  fetchedAt: string;
  issuedAt: string | null;
  eventAt: string | null;
  publishedAt: string | null;
  mediaType: string;
  sourceUrl: string | null;
  extractionStatus: "ready" | "partial" | "needs_ocr" | "unavailable";
  identityStatus: "verified" | "uncertain" | "rejected";
  subjects: Subject[];
  scope: AnalysisScope;
  kind: string;
};
export type MaterialInput = {
  id: string;
  title: string;
  kind: string;
  sourceVersionIds: string[];
  projectIds: string[];
  companyIds: string[];
};
export type LegalChunk = {
  id: string;
  lawVersionId: string;
  actId: string;
  title: string;
  article: string | null;
  paragraph: string | null;
  page: number | null;
  anchor: string | null;
  text: string;
  officialUrl: string;
  validFrom: string | null;
  validTo: string | null;
  versionEstablished: boolean;
  textComplete: boolean;
  contentHash: string;
  topics: string[];
  retrievedAt?: string;
  originalStorageKey?: string;
  originalHash?: string;
  embedding?: number[];
};
export type LegalCitation = {
  chunkId: string;
  lawVersionId: string;
  quote: string;
  start: number;
  end: number;
  applicableAt: string;
};
export type Finding = {
  id: string;
  type: "source_fact" | "author_claim" | "analysis_inference" | "uncertainty";
  subject: Subject;
  scope: AnalysisScope;
  event_at: string | null;
  title: string;
  explanation: string;
  evidence: EvidenceCitation[];
  legal: LegalCitation[];
  legal_conclusion: boolean;
  extraction_confidence: "high" | "medium" | "low" | null;
};
export type ReportStatement = { text: string; finding_ids: string[] };
export type ReportNarrative = {
  summary: ReportStatement[];
  findings: Finding[];
  timeline: { event_at: string | null; text: string; finding_ids: string[]; resolves_finding_id: string | null }[];
  strengths: ReportStatement[];
  concerns: ReportStatement[];
  unknowns: ReportStatement[];
  contradictions: ReportStatement[];
  changes_since_previous: ReportStatement[];
  coverage: {
    checked_source_version_ids: string[];
    earliest_event_at: string | null;
    gaps: string[];
    extraction_complete: boolean;
    legal_corpus_complete: boolean;
  };
};
export type AnalysisReport = ReportNarrative & {
  schema_version: typeof REPORT_SCHEMA_VERSION;
  subject: Subject;
  scope: AnalysisScope;
  language: "ru" | "kk";
  available_languages: ("ru" | "kk")[];
  source_versions: string[];
  generated_at: string;
  observation_cutoff_at: string;
  rules_version: string;
  analysis_version: string;
  runner_version: string;
  authored_fixture: boolean;
};

export type RiskFactorId = "R1" | "R2" | "R3" | "R4" | "R5" | "R6";
export type VerifiedRiskFact = {
  factor: RiskFactorId;
  state: "confirmed" | "not_confirmed" | "unknown";
  evidence: EvidenceCitation[];
  scope: AnalysisScope;
  explanation: string;
  verifiedBy: "deterministic" | "human";
  criterion: string;
  details?: Record<string, unknown>;
};
export type RiskAssessment = {
  rulesVersion: string;
  score: number;
  zone: "green" | "yellow" | "red";
  factors: { id: RiskFactorId; weight: number; state: VerifiedRiskFact["state"]; evidence: EvidenceCitation[]; explanation: string }[];
  unknownFactors: RiskFactorId[];
  label: string;
};
export type AnalysisContext = {
  subject: Subject;
  scope: AnalysisScope;
  /** Current confirmed scope identities; labels are untrusted data, not evidence of events. */
  projects: { id: string; name: string; city: string }[];
  sourceVersions: SourceVersionInput[];
  materials: MaterialInput[];
  evidence: EvidenceFragment[];
  readingContexts: SourceReadingContext[];
  legalChunks: LegalChunk[];
  previousReport: AnalysisReport | null;
  materialReports: AnalysisReport[];
  projectReports?: AnalysisReport[];
  riskFacts: VerifiedRiskFact[];
  observationCutoffAt: string;
};
export type AnalysisLimits = {
  maxDurationMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCostUsd: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  maxToolCalls: number;
  maxToolCharacters: number;
  maxMaterialCharacters: number;
  maxMaterials: number;
};
export type PreparedFact = {
  kind: "bin" | "date" | "payment" | "refund" | "deadline" | "price_change" | "additional_payment" | "liability" | "unilateral_change" | "acceptance" | "appendix" | "object";
  value: string;
  evidence: EvidenceCitation;
};
export type PreparedAnalysis = {
  context: AnalysisContext;
  facts: PreparedFact[];
  excerpts: EvidenceFragment[];
  readingContexts: (SourceReadingContext & { truncated: boolean })[];
  relevantLaw: LegalChunk[];
  warnings: string[];
  extractionFallback: { allowed: boolean; reason: string | null };
};
export type AnalysisRequest = {
  jobId: string;
  subject: Subject;
  sourceVersionIds: string[];
  rulesVersion: string;
  analysisVersion: string;
};
export type AnalysisUsage = { inputTokens: number; outputTokens: number; costUsd: number; durationMs: number; toolCalls: number; accounting?: "provider" | "upper_bound" };
export type AnalysisResult =
  | { status: "succeeded"; narrative: ReportNarrative; usage: AnalysisUsage; sessionId: string; model: string }
  | { status: "needs_configuration"; code: string; message: string; missing: string[] }
  | { status: "failed" | "limit_exceeded"; code: string; message: string; usage?: Partial<AnalysisUsage> };
export interface AnalysisRunner {
  readonly id: string;
  readonly version: string;
  run(request: AnalysisRequest, prepared: PreparedAnalysis, options: { limits: AnalysisLimits; signal?: AbortSignal; startedAt?: number; resumeSessionId?: string; onSession?: (sessionId: string) => Promise<void> }): Promise<AnalysisResult>;
}
export type AnalysisJobInput = AnalysisRequest & { idempotencyKey: string; runnerVersion: string; model: string };
export type AnalysisJobClaim = {
  jobId: string;
  runId: string;
  status: "claimed" | "busy" | "already_published";
  stages: Record<string, unknown>;
  reportId?: string;
};
export interface AnalysisRepository {
  claimAnalysisJob(input: AnalysisJobInput): Promise<AnalysisJobClaim>;
  readAnalysisContext(subject: Subject, sourceVersionIds?: string[]): Promise<AnalysisContext>;
  saveAnalysisStage(runId: string, stage: string, payload: unknown): Promise<void>;
  publishAnalysisAtomically(input: {
    runId: string;
    jobId: string;
    subject: Subject;
    inputVersionIds: string[];
    rulesVersion: string;
    body: AnalysisReport;
    risk: RiskAssessment;
    usage: AnalysisUsage;
  }): Promise<{ reportId: string; status: "published" | "already_published" | "superseded" }>;
  failAnalysisJob(runId: string, status: "failed" | "needs_configuration" | "limit_exceeded", error: { code: string; message: string; missing?: string[] }): Promise<void>;
  enqueueDependentAnalysis(subject: Subject, inputVersionIds: string[], rulesVersion: string): Promise<void>;
}
