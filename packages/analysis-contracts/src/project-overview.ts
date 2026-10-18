import { z } from "zod";

export const PROJECT_OVERVIEW_POLICY_VERSION = "project-overview-1";

export interface ProjectOverviewInput {
  projectId: string;
  fingerprint: string;
  projectName: string;
  parts: Array<{ id: string; name: string }>;
  sources: Array<{
    reference: string;
    materialId: string;
    materialVersionId: string;
    sourceVersionId: string;
    title: string;
    rawHash?: string;
    significantHash?: string;
    extractionVersion?: string;
    captureHash?: string;
    semanticFingerprint?: string;
    sourceUrl?: string;
    sourceName: string;
    scope: { type: "project" | "company"; id: string; partIds: string[] };
    attribution: string | null;
    text: string;
    evidence: Array<{ page: number | null; locator: string; text: string }>;
    kind: "source_claim" | "registry_observation" | "document_statement" | "news_statement";
  }>;
  gaps: string[];
}

const claimSchema = z.object({
  text: z.string().min(1).max(12_000),
  references: z.array(z.string().min(1)).min(1),
}).strict();

/** Model output contains reference tokens only; the host resolves immutable source records. */
export const projectOverviewDraftSchema = z.object({
  sections: z.array(z.object({
    title: z.string().min(1).max(400),
    claims: z.array(claimSchema).min(1),
  }).strict()),
  contradictions: z.array(claimSchema),
  unknowns: z.array(z.string().min(1).max(12_000)),
}).strict();

export type ProjectOverviewDraft = z.infer<typeof projectOverviewDraftSchema>;
export interface ProjectOverviewClaim {
  text: string;
  sources: ProjectOverviewInput["sources"];
}

export interface ProjectOverview {
  fingerprint: string;
  policyVersion: string;
  generatedAt: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number; costUsd: number; durationMs: number };
  sections: Array<{ title: string; claims: ProjectOverviewClaim[] }>;
  contradictions: ProjectOverviewClaim[];
  unknowns: string[];
  gaps: string[];
}
