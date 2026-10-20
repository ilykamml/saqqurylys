import type { PageReviewInput, PageReviewResult, CaptureEvidence } from '../../../../packages/connectors/src/page-review.js';
import { fullPageReviewScope, PAGE_REVIEW_MODEL, unavailablePageReview } from '../../../analysis/src/page-review-contracts.js';

/** Offline semantic fixture: only literal source mentions, never the requested target or invented evidence. */
export function capturedSubjectReview(input: PageReviewInput, subjects: { kind: 'project' | 'company'; name: string }[],
  linkRelations: Readonly<Record<string, PageReviewResult['links'][number]['relation']>> = {}): PageReviewResult {
  const { capture } = input;
  const review = unavailablePageReview(input, 'offline fixture');
  Object.assign(review, { status: 'reviewed', reason: null, modelObserved: PAGE_REVIEW_MODEL });
  review.coverage = { blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null })), unprocessedLinkIndices: [], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: [] };
  for (const subject of subjects) {
    const blocks = capture.blocks.filter(block => {
      const text = capture.text.slice(block.start, block.end);
      return text.toLocaleLowerCase().includes(subject.name.toLocaleLowerCase())
        && !(subject.kind === 'project' && /эко-отел|гостиниц|автомобил/iu.test(text));
    });
    if (!blocks.length) continue;
    const evidence: CaptureEvidence[] = blocks.map(block => ({ kind: 'block', index: block.index, start: 0,
      end: block.end - block.start, quote: capture.text.slice(block.start, block.end) }));
    if (subject.kind === 'project' && !evidence.some(proof => /Оскемен|Усть-Каменогорск/iu.test(proof.quote))) {
      const cityHeading = capture.blocks.find(item => item.kind === 'heading' && /Оскемен|Усть-Каменогорск/iu.test(capture.text.slice(item.start, item.end)));
      if (cityHeading) evidence.push({ kind: 'block', index: cityHeading.index, start: 0, end: cityHeading.end - cityHeading.start, quote: capture.text.slice(cityHeading.start, cityHeading.end) });
    }
    review.entities.push({ index: review.entities.length, kind: subject.kind, name: subject.name, city: null, address: null, identifiers: [], evidence });
  }
  // Mirror the production filtered link inventory; DOM-only developer witnesses are separate.
  const reviewedLinkIndices = new Set(fullPageReviewScope(capture).linkIndices);
  review.links = capture.links.filter(link => reviewedLinkIndices.has(link.index)).flatMap(link => {
    const block = capture.blocks.find(block => link.blockIndices.includes(block.index)) ?? capture.blocks.find(block => link.text && capture.text.slice(block.start, block.end).includes(link.text));
    if (!block) return [{ linkIndex: link.index, relation: 'unknown' as const, entityIndices: [], evidence: [] }];
    const evidence: CaptureEvidence[] = [{ kind: 'block', index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) }];
    const relation = linkRelations[link.resolvedUrl ?? ''] ?? (/\.pdf(?:$|[?#])/iu.test(link.resolvedUrl ?? '') ? 'document' : 'context');
    return [{ linkIndex: link.index, relation, entityIndices: [], evidence }];
  });
  review.images = capture.images.map(image => ({ imageIndex: image.index, role: 'illustration', entityIndices: [], blockIndices: image.blockIndices }));
  review.attachments = capture.attachments.map(attachment => ({ attachmentIndex: attachment.index, role: 'document', entityIndices: [] }));
  return review;
}
