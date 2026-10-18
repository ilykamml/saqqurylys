import { z } from 'zod';
import type { SourceImageCandidate } from '../../../packages/connectors/src/types.js';

export const IMAGE_REVIEW_MODEL = 'gpt-6-luna';
export const IMAGE_REVIEW_POLICY_VERSION = 'image-review-2';

export interface ImageReviewInput {
  image: { bytes: Uint8Array; mediaType: 'image/jpeg' };
  project: { id: string; name: string; city: string; address: string; developerNames: string[]; aliases?: string[]; sourceUrls?: string[] };
  origin: {
    sourceId: string;
    sourceUrl: string;
    caption?: string;
    alt?: string;
    placement: SourceImageCandidate['placement'];
    identityStatus: 'matched' | 'ambiguous';
    nativeProjectGallery: boolean;
    /** A current native source reports this exact destination; not verified ownership or image identity. */
    sourceReportedWebsite?: {
      relation: 'source_reported_destination_not_ownership';
      url: string;
      sourceId: string;
      sourceVersionId: string;
      rawHash: string;
      provenance: { sourceUrl: string; locator: string; quote?: string };
    };
    observedPost?: { caption: string; channel: string | null };
  };
  references?: { bytes: Uint8Array; mediaType: 'image/jpeg' }[];
}

export const imageReviewVerdictSchema = z.object({
  relevance: z.enum(['project', 'unrelated', 'uncertain']),
  category: z.enum(['construction', 'completed', 'render', 'floorplan', 'interior', 'map', 'person', 'logo', 'other']),
  beautyScore: z.number().int().min(0).max(100),
  displayQuality: z.enum(['usable', 'low_quality']).optional(),
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().min(1).max(1600),
}).strict();

export type ImageReviewVerdict = z.infer<typeof imageReviewVerdictSchema>;

/** Object imagery may illustrate a gallery; documents, banners, logos and portraits remain source material. */
export const PROJECT_GALLERY_IMAGE_CATEGORIES: readonly ImageReviewVerdict['category'][] = [
  'construction', 'completed', 'render', 'floorplan', 'interior', 'map',
];

export interface ImageReviewResult {
  verdict: ImageReviewVerdict;
  model: string;
  policyVersion: string;
  reviewedAt: string;
  usage: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
}
