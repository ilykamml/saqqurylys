import { z } from 'zod';
import { IMAGE_REVIEW_MODEL } from './image-review-contracts.js';

export const AD_PREVIEW_POLICY_VERSION = 'native-ad-preview-1';
export const adPreviewVerdictSchema = z.object({
  safeForPublicAdPreview: z.boolean(),
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().min(1).max(1600),
}).strict();
export const adPreviewResultSchema = z.object({
  verdict: adPreviewVerdictSchema,
  observedSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  model: z.literal(IMAGE_REVIEW_MODEL),
  policyVersion: z.literal(AD_PREVIEW_POLICY_VERSION),
  reviewedAt: z.string().datetime(),
  usage: z.object({ inputTokens: z.number().int().nonnegative().nullable(),outputTokens: z.number().int().nonnegative().nullable(),costUsd: z.number().nonnegative().nullable() }).strict(),
}).strict();
export type AdPreviewResult = z.infer<typeof adPreviewResultSchema>;

/** Uncertainty is a refusal, not an implicit permission. This never checks native origin or rights. */
export function isSafeAdPreview(result: AdPreviewResult): boolean {
  return result.verdict.safeForPublicAdPreview && result.verdict.confidence >= 0.8;
}
