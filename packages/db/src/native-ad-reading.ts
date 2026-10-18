import { createHash } from 'node:crypto';
import type { EvidenceFragment, SourceReadingContext } from '../../analysis-contracts/src/types.js';
import type { Material, MaterialVersion } from '../../domain/src/index.js';
import { capturedCopy } from './advertisement-text-publication.js';
import type { MaterialCapture } from '../../connectors/src/page-review.js';

/** Literal creative copy only; never expose the native JSON or technical capture inventory. */
export function nativeAdCreativeFields(capture: MaterialCapture, nativeId: string): { kind: string; text: string; locator: string }[] {
  if (!/^\d{3,30}$/u.test(nativeId) || !capture.parserVersion.endsWith('/meta-native-material-1')) return [];
  const prefix = `json:meta-ad:${nativeId}/snapshot/`;
  return capture.blocks.flatMap(block => {
    if (!block.locator.startsWith(prefix)) return [];
    const path = block.locator.slice(prefix.length);
    const match = /^(?:cards\/\d+\/)?(body(?:\/text)?|title|caption|link_description)$/u.exec(path);
    if (!match) return [];
    const key = path.slice(path.lastIndexOf('/') + 1);
    const marker = `${key} (string): `;
    const stored = capture.text.slice(block.start, block.end);
    if (!stored.startsWith(marker)) return [];
    const text = stored.slice(marker.length);
    return text.trim() ? [{ kind: match[1]!.startsWith('body') ? 'body' : match[1]!, text, locator: block.locator }] : [];
  });
}

/** Internal analysis evidence from an already AI-admitted private reading; never a public quotation grant. */
export function nativeAdPublisherEvidence(material: Material, version: MaterialVersion, reading?: SourceReadingContext): EvidenceFragment | undefined {
  const metadata = version.metadata;
  if (material.sourceId !== 'meta-ads' || material.kind !== 'advertisement' || !metadata || !reading || !version.rawHash
    || material.metadata.aiUsePermitted === false || metadata.aiUsePermitted === false
    || reading.materialId !== material.id || reading.materialVersionId !== version.id || reading.sourceVersionId !== version.sourceVersionId
    || reading.sourceUrl !== material.url || metadata.text !== reading.text
    || reading.contentHash !== createHash('sha256').update(reading.text).digest('hex')
    || !version.extractionVersion.startsWith(`${reading.extractionVersion}:`)
    || !version.extractionVersion.endsWith(`:private-reading-1:${reading.contentHash}`)) return;
  const copy = capturedCopy(material.sourceId, metadata, version.rawHash, reading.text, material.url ?? '');
  if (!copy || copy.mode !== 'source_text') return;
  return { id: `${version.id}-native-publisher-body`, materialId: material.id, sourceVersionId: version.sourceVersionId,
    extractionVersion: version.extractionVersion, locator: `${copy.locator}/text:offset:0-${reading.text.length}`, text: reading.text };
}
