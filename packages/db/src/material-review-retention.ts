import type { MaterialCapture, PageReviewResult } from '../../connectors/src/page-review.js';

type ArchivedReview = { capture: MaterialCapture; review: PageReviewResult };

/**
 * Fail closed for the same immutable capture and reading policy: replacing current
 * data must not forget any processed source occurrence. Counts cannot establish
 * dominance (different partial attempts may cover disjoint portions).
 *
 * This is deliberately not a semantic union. Exact batch results and their derived
 * identity projections belong to the reading pipeline; an attempted archive stays
 * separate from current facts/links. Equal or dominating coverage may replace the
 * current review, including rephrased claims; partial is never promoted to complete.
 * Metadata has no explicit processed inventory in this contract and is not inferred.
 */
export function shouldRetainMaterialReview(current: ArchivedReview, attempted: ArchivedReview): boolean {
  const left = current.review;
  const right = attempted.review;
  if (current.capture.origin.rawHash !== attempted.capture.origin.rawHash
    || current.capture.captureHash !== attempted.capture.captureHash) return false;
  if (left.status === 'unavailable' || !left.coverage.blocks.some(block => block.status === 'processed')) return false;

  // Preserve the original no-reading protection even when a timeout returned no
  // observed model or the requested policy changed: there is nothing to replace
  // useful current data with, and retaining it does not merge incompatible output.
  const noReading = !right.coverage.blocks.some(block => block.status === 'processed')
    && (right.status === 'unavailable' || right.coverage.blocks.some(block => block.status === 'unprocessed'));
  if (noReading) return true;

  if (current.capture.parserVersion !== attempted.capture.parserVersion
    || left.contractVersion !== right.contractVersion
    || left.modelRequested !== right.modelRequested
    || left.modelObserved !== right.modelObserved
    || left.instructionFingerprint !== right.instructionFingerprint) return false;

  const processed = new Set(right.coverage.blocks.filter(block => block.status === 'processed').map(block => block.index));
  if (left.coverage.blocks.some(block => block.status === 'processed' && !processed.has(block.index))) return true;

  for (const [inventory, unprocessed] of [
    ['links', 'unprocessedLinkIndices'],
    ['images', 'unprocessedImageIndices'],
    ['attachments', 'unprocessedAttachmentIndices'],
  ] as const) {
    const previouslyUnprocessed = new Set(left.coverage[unprocessed]);
    const nowUnprocessed = new Set(right.coverage[unprocessed]);
    if (current.capture[inventory].some(item => !previouslyUnprocessed.has(item.index) && nowUnprocessed.has(item.index))) return true;
  }
  return false;
}
