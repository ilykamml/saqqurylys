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
