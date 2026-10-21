import { z } from "zod";
import type { AnalysisScope, RiskFactorId } from "./types.js";

export type MaterialScope = AnalysisScope;
export type MaterialTextInput = {
  key: string;
  source: { ref: string; name: string; title: string; author: string | null; dates: { role: string; value: string }[] };
  object: { name: string; city: string; scope: MaterialScope };
  segments: { ref: string; text: string; kind: "prose" | "source_fields" }[];
  coverage: { complete: boolean; reason: string | null };
  alreadyCovered: { factor: RiskFactorId | null; scopeKey: string; factKey: string; summary: string }[];
};

const shortText = z.string().min(1).max(2_000);
export const materialScopeSchema = z.object({
  projectId: z.string().min(1).max(200).nullable(),
  partIds: z.array(z.string().min(1).max(200)).max(100),
  companyBins: z.array(z.string().regex(/^\d{12}$/)).max(100),
}).strict();
export const materialTextInputSchema = z.object({
  key: z.string().min(1).max(500),
  source: z.object({
    ref: z.string().min(1).max(200), name: shortText, title: shortText,
    author: z.string().max(500).nullable(),
    dates: z.array(z.object({ role: shortText, value: shortText }).strict()).max(30),
  }).strict(),
  object: z.object({ name: shortText, city: z.string().max(500), scope: materialScopeSchema }).strict(),
  segments: z.array(z.object({ ref: z.string().min(1).max(200), text: z.string().min(1).max(100_000), kind: z.enum(["prose", "source_fields"]) }).strict()),
  coverage: z.object({ complete: z.boolean(), reason: z.string().max(2_000).nullable() }).strict(),
  alreadyCovered: z.array(z.object({ factor: z.enum(["R1", "R2", "R3", "R4", "R5", "R6"]).nullable(), scopeKey: shortText, factKey: shortText, summary: shortText }).strict()).max(100),
}).strict();

const referenceList = z.array(z.string().min(1).max(200));
export const materialDigestSchema = z.object({
  inputKey: z.string().min(1).max(500),
  status: z.enum(["read", "partial", "unrelated"]),
  summary: z.string().max(3_000),
  category: z.enum(["passport", "documents", "offer", "advertising", "progress", "complaint", "news", "company", "contradiction", "other"]),
  recommendations: z.array(z.object({
    factor: z.enum(["R1", "R2", "R3", "R4", "R5", "R6"]),
    direction: z.enum(["supports", "counters", "insufficient"]), reason: shortText,
    references: referenceList,
  }).strict()).max(12),
  reportImpact: z.object({ value: z.boolean(), reason: shortText, references: referenceList }).strict(),
  statements: z.array(z.object({ key: shortText, text: shortText, references: referenceList, scope: materialScopeSchema }).strict()).max(30),
  unknowns: z.array(shortText).max(30),
}).strict();
export type MaterialDigest = z.infer<typeof materialDigestSchema>;
