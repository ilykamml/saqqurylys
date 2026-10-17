import type { MaterialKind } from './types.js';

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

const reviewedKinds: Readonly<Record<string, MaterialKind>> = {
  advertisement: 'advertisement', advertising: 'advertisement', ad: 'advertisement',
  news: 'news', article: 'news', news_article: 'news', social_media_post: 'news',
  social_media_profile: 'news', social_post: 'news', social_profile: 'news',
  document: 'document', public_hearing_protocol: 'document', visual_document: 'document',
  official_notice: 'official_notice', public_notice: 'official_notice',
  court_act: 'court_act', telegram_post: 'telegram_post',
};

/** Project a validated capture review, never the connector's operator/source category. */
export function reviewedMaterialKind(review: PageReviewResult, fallback: MaterialKind): MaterialKind {
  if (review.status === 'unavailable' || !review.modelObserved) return fallback;
  const kind = review.material.kind.trim().toLowerCase().replace(/[\s-]+/gu, '_');
  return Object.hasOwn(reviewedKinds, kind) ? reviewedKinds[kind]! : fallback;
}
