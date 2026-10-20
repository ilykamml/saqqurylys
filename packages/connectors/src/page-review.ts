import { z } from 'zod';
import type { MaterialKind } from './types.js';
import { INSTAGRAM_POST_TYPE } from '../../analysis-contracts/src/structured-facts.js';
import { instagramPostLinkMatches } from './instagram-post.js';
/** Exact, target-independent inventory of one acquired source; original bytes stay private. */
export interface MaterialCapture {
  captureHash: string;
  parserVersion: string;
  origin: {
    sourceUrl: string;
    requestedUrl: string;
    rawHash: string;
    contentType: string;
    textOrigin: 'publisher_body' | 'index_only' | 'api' | 'browser_dom' | 'document_text' | 'ocr';
  };
  text: string;
  blocks: { index: number; start: number; end: number; locator: string; page: number | null; group: string | null; kind: 'heading' | 'paragraph' | 'list' | 'table' | 'caption' | 'structured_field' | 'other' }[];
  metadata: { index: number; key: string; rawValue: string; locator: string }[];
  links: { index: number; rawUrl: string; resolvedUrl: string | null; text: string; locator: string; blockIndices: number[]; fetchAllowed: boolean }[];
  images: { index: number; locator: string; blockIndices: number[]; candidates: { rawUrl: string; resolvedUrl: string | null; origin: 'src' | 'srcset' | 'lazy' | 'css' | 'metadata' }[]; alt: string | null; caption: string | null; width: number | null; height: number | null }[];
  attachments: { index: number; linkIndices: number[]; locator: string; declaredMediaType: string | null; label: string | null }[];
  completeness: { text: 'complete' | 'partial' | 'unavailable'; links: 'complete' | 'partial'; images: 'complete' | 'partial'; attachments: 'complete' | 'partial'; missingPages: number[]; limitations: string[] };
}

/** UTF-16 offsets are local to the named block's text or metadata.rawValue. */
export interface CaptureEvidence {
  kind: 'block' | 'metadata';
  index: number;
  start: number;
  end: number;
  quote: string;
}

export interface PageReviewInput {
  capture: MaterialCapture;
  /** Private transient PDF bytes; never persisted in snapshots or model-visible JSON. */
  document?: { bytes: Uint8Array; pageCount: number };
  signal?: AbortSignal;
}

export interface PageReviewSemanticResult {
  status: 'reviewed' | 'partial' | 'unavailable';
  /** Required explanation for partial/unavailable results; null for a complete review. */
  reason: string | null;
  material: {
    kind: string;
    subtype: string | null;
    title: string | null;
    language: string | null;
    summary: string;
    publisher: { name: string; evidence: CaptureEvidence[] } | null;
    authors: { name: string; evidence: CaptureEvidence[] }[];
  };
  contentGroups: { label: string; role: string; blockIndices: number[] }[];
  entities: {
    index: number;
    kind: 'project' | 'project_part' | 'company' | 'legal_entity' | 'person' | 'organization' | 'program' | 'document' | 'place';
    name: string;
    identifiers: { kind: string; value: string; evidence: CaptureEvidence[] }[];
    city: string | null;
    address: string | null;
    evidence: CaptureEvidence[];
  }[];
  mentions: { entityIndex: number; evidence: CaptureEvidence[] }[];
  dates: {
    index: number;
    raw: string;
    value: string | null;
    end: string | null;
    precision: 'instant' | 'day' | 'month' | 'quarter' | 'year' | 'interval' | 'unknown';
    timezone: string | null;
    role: 'published' | 'modified' | 'issued' | 'signed' | 'registered' | 'effective_from' | 'effective_until' | 'event' | 'planned' | 'observation' | 'mentioned';
    evidence: CaptureEvidence[];
  }[];
  statements: {
    index: number;
    kind: 'fact' | 'event' | 'offer' | 'status' | 'attributed_statement';
    text: string;
    subjectEntityIndices: number[];
    objectEntityIndices: number[];
    attributedToEntityIndex: number | null;
    dateIndices: number[];
    evidence: CaptureEvidence[];
  }[];
  links: { linkIndex: number; relation: 'primary_source' | 'document' | 'project' | 'developer' | 'context' | 'navigation' | 'unknown'; entityIndices: number[]; evidence: CaptureEvidence[] }[];
  images: { imageIndex: number; role: string; entityIndices: number[]; blockIndices: number[] }[];
  attachments: { attachmentIndex: number; role: string; entityIndices: number[] }[];
  coverage: {
    blocks: { index: number; status: 'processed' | 'excluded' | 'unprocessed'; reason: string | null }[];
    unprocessedLinkIndices: number[];
    unprocessedImageIndices: number[];
    unprocessedAttachmentIndices: number[];
    limitations: string[];
  };
  unknowns: { question: string; status: 'not_stated' | 'unreadable' | 'unprocessed' | 'not_applicable' | 'ambiguous'; entityIndices: number[]; blockIndices: number[] }[];
}

/** Host-owned envelope: none of these fields are accepted from the model. */
export interface PageReviewResult extends PageReviewSemanticResult {
  /** Visual observations, not literal source quotations or evidence for extracted claims. */
  visual?: {
    rawHash: string;
    pageCount: number;
    pages: { page: number; imageHash: string; inputBytes: number; description: string }[];
    unreadPages: number[];
  };
  contractVersion: string;
  captureHash: string;
  modelRequested: string;
  modelObserved: string | null;
  parsedAt: string;
  usage: { inputTokens: number; outputTokens: number; costUsd: number; durationMs: number; toolCalls: number; accounting: 'provider' | 'upper_bound' };
  instructionFingerprint: string;
}

const socialProofProvenance = z.object({ sourceUrl: z.string().url(), locator: z.string().min(1), quote: z.string().min(1) }).passthrough();
const socialProofEvidence = z.object({ kind: z.enum(['block', 'metadata']), index: z.number().int().nonnegative(),
  start: z.number().int().nonnegative(), end: z.number().int().positive(), quote: z.string().min(1) });
const socialProofHash = z.string().regex(/^[a-f0-9]{64}$/u);
const publisherCandidateSchema = z.object({
  projectId: z.string().min(1),
  landing: z.object({
    materialId: z.string().min(1), materialVersionId: z.string().min(1), sourceVersionId: z.string().min(1),
    rawHash: socialProofHash, captureHash: socialProofHash, reviewSha256: socialProofHash, reviewFingerprint: socialProofHash,
    sourceUrl: z.string().url(), rootLink: socialProofProvenance,
    confirmedProjectLink: z.object({
      linkId: z.string().min(1), subjectType: z.literal('project'), subjectId: z.string().min(1),
      confirmed: z.literal(true), basis: z.string().min(1), partIds: z.array(z.string()).length(0),
    }).strict(),
    classification: z.object({
      kind: z.literal('website'), subtype: z.literal('real_estate_project_page'),
      projectName: z.string().min(1), city: z.string().min(1), publisherName: z.string().min(1),
      projectEvidence: z.array(socialProofEvidence).min(1), publisherEvidence: z.array(socialProofEvidence).min(1),
      offerEvidence: z.array(socialProofEvidence).min(1),
    }).strict(),
  }).strict(),
  homepage: z.object({
    materialId: z.string().min(1), materialVersionId: z.string().min(1), sourceVersionId: z.string().min(1),
    rawHash: socialProofHash, captureHash: socialProofHash, reviewSha256: socialProofHash, reviewFingerprint: socialProofHash,
    sourceUrl: z.string().url(), kind: z.literal('company_website'), subtype: z.literal('homepage'),
    publisherName: z.string().min(1), publisherEvidence: z.array(socialProofEvidence).min(1),
    profileUrl: z.string().url(), profileLink: socialProofProvenance,
  }).strict(),
}).strict();
/** Host-issued source attribution, not a model ownership verdict or proof that money was received. */
export const socialPromotionProofSchema = z.object({
  version: z.literal(1), captureHash: z.string().regex(/^[a-f0-9]{64}$/u), rawHash: z.string().regex(/^[a-f0-9]{64}$/u),
  scope: z.object({ projectId: z.string().min(1), partIds: z.array(z.string().min(1)) }),
  profileUrl: z.string().url(),
  account: z.object({ subject: z.object({ type: z.enum(['project', 'company']), id: z.string().min(1) }),
    sourceVersionId: z.string().min(1), rawHash: z.string().regex(/^[a-f0-9]{64}$/u), provenance: socialProofProvenance }),
  publisher: socialProofProvenance,
  promotion: z.object({ kind: z.enum(['promotion', 'offer']), evidence: z.array(socialProofEvidence).min(1) }),
  projectEvidence: z.array(socialProofEvidence).min(1),
  publisherCandidate: publisherCandidateSchema.optional(),
});
export type SocialPromotionProof = z.infer<typeof socialPromotionProofSchema>;
export interface SocialPromotionContext {
  capture: MaterialCapture;
  scope: { projectId: string; partIds: readonly string[] };
  /** Producer verifies the current first-party website/version/outbound-link and confirmed project binding. */
  proof: unknown;
}

/** Current saved account profile and its captured link to this exact post, with a confirmed project link. */
export interface SocialProfilePromotionContext {
  capture: MaterialCapture;
  scope: { projectId: string; partIds: readonly string[] };
  profile: {
    materialId: string;
    materialVersionId: string;
    sourceVersionId: string;
    rawHash: string;
    url: string;
    capture: MaterialCapture;
    review: PageReviewResult;
    reviewFingerprint: string;
    identityProof: { captureHash: string; reviewFingerprint: string; subjectId: string;
      evidence: { sourceUrl: string; quote: string }[] };
    confirmedProjectLink: {
      id: string;
      subjectId: string;
      confirmed: true;
      basis: string;
      partIds: readonly string[];
    };
    postLink: { sourceUrl: string; locator: string; quote: string; url: string };
  };
}

/** Replays the same exact post proof for ingest and DTO; never infers identity from an account alone. */
export function validateSocialPromotionProof(review: PageReviewResult, context: SocialPromotionContext): SocialPromotionProof | undefined {
  if (review.status === 'unavailable' || !review.modelObserved) return;
  const parsed = socialPromotionProofSchema.safeParse(context.proof);
  if (!parsed.success) return;
  const proof = parsed.data;
  const { capture, scope } = context;
  if (capture.origin.contentType !== INSTAGRAM_POST_TYPE || proof.captureHash !== capture.captureHash || review.captureHash !== capture.captureHash || proof.rawHash !== capture.origin.rawHash ||
    proof.scope.projectId !== scope.projectId || JSON.stringify([...proof.scope.partIds].sort()) !== JSON.stringify([...scope.partIds].sort()) ||
    proof.account.subject.type === 'project' && proof.account.subject.id !== scope.projectId ||
    proof.publisher.sourceUrl !== capture.origin.sourceUrl) return;
  try {
    const post = new URL(capture.origin.sourceUrl);
    const profile = new URL(proof.profileUrl);
    const website = new URL(proof.account.provenance.sourceUrl);
    if (post.protocol !== 'https:' || !['instagram.com', 'www.instagram.com'].includes(post.host) || post.username || post.password ||
      !/^\/(?:p|reel)\/[A-Za-z0-9_-]{5,64}\/?$/u.test(post.pathname) &&
      !/^\/stories\/[A-Za-z0-9_.]{1,30}\/\d+\/?$/u.test(post.pathname) ||
      profile.protocol !== 'https:' || !['instagram.com', 'www.instagram.com'].includes(profile.host) || profile.username || profile.password || profile.search || profile.hash ||
      website.protocol !== 'https:' || website.username || website.password || ['instagram.com', 'www.instagram.com'].includes(website.hostname)) return;
    const username = proof.publisher.quote.replace(/^@/u, '');
    if (!/^[A-Za-z0-9_.]{1,30}$/u.test(username) || profile.pathname.replace(/\/$/u, '').toLowerCase() !== `/${username.toLowerCase()}`) return;
    const candidate = proof.publisherCandidate;
    if (candidate) {
      const { landing, homepage } = candidate;
      const landingUrl = new URL(landing.sourceUrl);
      const homepageUrl = new URL(homepage.sourceUrl);
      const root = new URL(landing.rootLink.quote);
      const homepageProfile = new URL(homepage.profileUrl);
      if (candidate.projectId !== scope.projectId || landing.confirmedProjectLink.subjectId !== candidate.projectId ||
        proof.account.subject.type !== 'project' || proof.account.subject.id !== candidate.projectId ||
        landing.classification.kind !== 'website' || landing.classification.subtype !== 'real_estate_project_page' ||
        homepage.kind !== 'company_website' || homepage.subtype !== 'homepage' ||
        !landing.classification.publisherName.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') ||
        landing.classification.publisherName.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') !==
          homepage.publisherName.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') ||
        landing.classification.projectEvidence.length === 0 || landing.classification.publisherEvidence.length === 0 ||
        landing.classification.offerEvidence.length === 0 ||
        !landing.classification.projectEvidence.some(projectEvidence => projectEvidence.kind === 'block' &&
          landing.classification.publisherEvidence.some(publisherEvidence => publisherEvidence.kind === 'block'
            && publisherEvidence.index === projectEvidence.index) &&
          landing.classification.offerEvidence.some(offerEvidence => offerEvidence.kind === 'block'
            && offerEvidence.index === projectEvidence.index)) ||
        landing.rootLink.sourceUrl !== landing.sourceUrl || !/^html:a:\d+$/u.test(landing.rootLink.locator) ||
        landing.rootLink.quote !== homepage.sourceUrl ||
        landingUrl.protocol !== 'https:' || landingUrl.username || landingUrl.password ||
        homepageUrl.protocol !== 'https:' || homepageUrl.username || homepageUrl.password ||
        homepageUrl.pathname !== '/' || homepageUrl.search || homepageUrl.hash || landingUrl.origin !== homepageUrl.origin ||
        root.protocol !== 'https:' || root.username || root.password || root.origin !== landingUrl.origin ||
        root.pathname !== '/' || root.search || root.hash ||
        homepage.profileLink.sourceUrl !== homepage.sourceUrl || !/^html:a:\d+$/u.test(homepage.profileLink.locator) ||
        homepage.sourceUrl !== proof.account.provenance.sourceUrl || homepage.sourceVersionId !== proof.account.sourceVersionId ||
        homepage.rawHash !== proof.account.rawHash || homepage.profileLink.locator !== proof.account.provenance.locator ||
        homepage.profileLink.quote !== proof.account.provenance.quote ||
        homepageProfile.protocol !== 'https:' ||
        !['instagram.com', 'www.instagram.com'].includes(homepageProfile.hostname) ||
        homepageProfile.username || homepageProfile.password || homepageProfile.search || homepageProfile.hash ||
        homepage.profileUrl !== proof.profileUrl ||
        homepageProfile.pathname.replace(/\/$/u, '').toLowerCase() !== profile.pathname.replace(/\/$/u, '').toLowerCase()) return;
    }
    const publisher = capture.metadata.find(entry => entry.locator === proof.publisher.locator && entry.rawValue === proof.publisher.quote &&
      (entry.key === 'post:uploader' && entry.locator === 'tool:gallery-dl:uploader' ||
        entry.key === 'post:channel' && entry.locator === 'tool:yt-dlp:channel' && !/^\d+$/u.test(username) ||
        entry.key === 'post:uploaderId' && entry.locator === 'tool:yt-dlp:uploader_id' && !/^\d+$/u.test(username)));
    if (!publisher) return;
  } catch { return; }
  for (const evidence of [...proof.promotion.evidence, ...proof.projectEvidence]) {
    const block = evidence.kind === 'block' ? capture.blocks.find(candidate => candidate.index === evidence.index) : undefined;
    const source = evidence.kind === 'block' ? block && capture.text.slice(block.start, block.end)
      : capture.metadata.find(entry => entry.index === evidence.index)?.rawValue;
    if (evidence.kind === 'block' && review.coverage.blocks.find(entry => entry.index === evidence.index)?.status !== 'processed') return;
    if (!source || evidence.end <= evidence.start || evidence.end > source.length || source.slice(evidence.start, evidence.end) !== evidence.quote) return;
  }
  // A footer/contact or a different project elsewhere in the post cannot supply presentation scope.
  if (!proof.promotion.evidence.some(promotion => promotion.kind === 'block' &&
    proof.projectEvidence.some(project => project.kind === 'block' && project.index === promotion.index))) return;
  return proof;
}
export function validateSocialProfilePromotion(review: PageReviewResult, context: SocialProfilePromotionContext): boolean {
  const { capture, scope, profile } = context;
  const presentation = review.contentGroups.some(group =>
    ['project_presentation', 'основное содержание'].includes(group.role.trim().toLowerCase())
    && group.blockIndices.some(index => review.coverage.blocks.some(block => block.index === index && block.status === 'processed')));
  if (review.status === 'unavailable' || !review.modelObserved || review.captureHash !== capture.captureHash
    || capture.origin.contentType !== INSTAGRAM_POST_TYPE || !presentation || scope.partIds.length > 0
    || !profile.materialId || !profile.materialVersionId || !profile.sourceVersionId
    || !/^[a-f0-9]{64}$/u.test(profile.rawHash)
    || profile.confirmedProjectLink.subjectId !== scope.projectId || !profile.confirmedProjectLink.id
    || !profile.confirmedProjectLink.basis || profile.confirmedProjectLink.partIds.length > 0
    || profile.capture.origin.sourceUrl !== profile.url || profile.capture.origin.rawHash !== profile.rawHash
    || profile.review.status === 'unavailable' || !profile.review.modelObserved
    || profile.review.captureHash !== profile.capture.captureHash || !profile.reviewFingerprint
    || profile.identityProof.captureHash !== profile.capture.captureHash
    || profile.identityProof.reviewFingerprint !== profile.reviewFingerprint
    || profile.identityProof.subjectId !== scope.projectId || !profile.identityProof.evidence.length
    || profile.identityProof.evidence.some(evidence => evidence.sourceUrl !== profile.url || !evidence.quote
      || !profile.capture.text.includes(evidence.quote))
    || profile.postLink.sourceUrl !== profile.url || profile.postLink.url !== capture.origin.sourceUrl
    || !profile.postLink.locator || profile.postLink.locator.length > 2_048) return false;
  const linked = profile.capture.links.filter(link => link.locator === profile.postLink.locator
    && link.resolvedUrl && link.fetchAllowed && instagramPostLinkMatches(capture.origin.sourceUrl, link.resolvedUrl, profile.url));
  return linked.length === 1 && linked[0]!.text === profile.postLink.quote;
}


const reviewedKinds: Readonly<Record<string, MaterialKind>> = {
  advertisement: 'advertisement', advertising: 'advertisement', ad: 'advertisement',
  news: 'news', article: 'news', news_article: 'news', social_media_post: 'news',
  social_media_profile: 'news', social_post: 'news', social_profile: 'news',
  document: 'document', public_hearing_protocol: 'document', visual_document: 'document',
  official_notice: 'official_notice', public_notice: 'official_notice',
  court_act: 'court_act', telegram_post: 'telegram_post',
};

function explicitlyReviewedAdvertisement(review: PageReviewResult): boolean {
  const advertisingBlocks = new Set(review.contentGroups
    .filter(group => ['advertising_content', 'основное рекламное содержание'].includes(group.role.trim().toLowerCase()))
    .flatMap(group => group.blockIndices.filter(index =>
      review.coverage.blocks.some(block => block.index === index && block.status === 'processed'))));
  if (!advertisingBlocks.size) return false;
  return review.statements.some(statement => statement.kind === 'offer'
    && statement.subjectEntityIndices.some(index =>
      review.entities.some(entity => entity.index === index && (entity.kind === 'project' || entity.kind === 'project_part')))
    && statement.evidence.some(evidence => evidence.kind === 'block' && advertisingBlocks.has(evidence.index))
    && statement.attributedToEntityIndex !== null);
}

/** Project a validated capture review, never the connector's operator/source category. */
export function reviewedMaterialKind(review: PageReviewResult, fallback: MaterialKind,
  promotion?: SocialPromotionContext | SocialProfilePromotionContext): MaterialKind {
  if (promotion && 'profile' in promotion && validateSocialProfilePromotion(review, promotion)) return 'advertisement';
  if (promotion && 'proof' in promotion && validateSocialPromotionProof(review, promotion)) return 'advertisement';
  if (review.status === 'unavailable' || !review.modelObserved) return fallback;
  if (explicitlyReviewedAdvertisement(review)) return 'advertisement';
  const kind = review.material.kind.trim().toLowerCase().replace(/[\s-]+/gu, '_');
  return Object.hasOwn(reviewedKinds, kind) ? reviewedKinds[kind]! : fallback;
}
