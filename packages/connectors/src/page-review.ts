import type { SourceTarget } from './types.js';

export interface PageReviewInput {
  sourceUrl: string;
  rawHash: string;
  text: string;
  target: SourceTarget;
  links: { url: string; text: string; locator: string }[];
  signal?: AbortSignal;
}
export interface PageReviewResult {
  status: 'reviewed' | 'unavailable';
  summary: string;
  facts: { quote: string }[];
  links: { url: string; locator: string; relation: 'project' | 'document' | 'developer' }[];
  reason?: string;
}
