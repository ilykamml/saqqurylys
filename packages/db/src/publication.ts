import { createHash } from 'node:crypto';
import type { ExtractedPage, NormalizedSourceRecord } from '../../connectors/src/types.js';
import type { Source } from '../../domain/src/index.js';

export interface SourcePublication {
  text: string;
  pages: ExtractedPage[];
  extractionVersion: string;
  textOnly: boolean;
  basis: string;
}

/** Permission for an extracted fact or quotation never publishes the source's raw file. */
export function prepareSourcePublication(source: Source, normalized: NormalizedSourceRecord): SourcePublication | null {
  if (source.config.publicDisplay === true && normalized.metadata.publicDisplayPermitted !== false && normalized.metadata.rawPublicDisplay !== false) {
    return { text: normalized.text, pages: normalized.pages, extractionVersion: normalized.parserVersion, textOnly: false, basis: source.rights };
  }
  let text = '';
  let basis = '';
  let kind = 'facts';
  const projection = normalized.metadata.publicProjection;
  if (source.config.publicFacts === true && normalized.metadata.publicFactsPermitted === true) {
    if (projection && typeof projection === 'object' && !Array.isArray(projection)
      && 'kind' in projection && projection.kind === 'facts'
      && 'text' in projection && typeof projection.text === 'string'
      && 'basis' in projection && typeof projection.basis === 'string') {
      text = projection.text; basis = projection.basis;
    } else if (typeof normalized.metadata.publicFactsBasis === 'string') {
      text = normalized.text; basis = normalized.metadata.publicFactsBasis;
    }
  } else if (source.config.publicQuotations === true) {
    if (projection && typeof projection === 'object' && !Array.isArray(projection)
      && 'kind' in projection && projection.kind === 'quotation'
      && 'text' in projection && typeof projection.text === 'string'
      && 'basis' in projection && typeof projection.basis === 'string') {
      const quotes = projection.text.split(/\n\s*\n/u).map(value => value.trim()).filter(Boolean);
      if (quotes.length && projection.text.length <= 1000 && projection.text.length <= normalized.text.length * 0.2
        && quotes.every(quote => normalized.text.includes(quote))) {
        text = projection.text;
        basis = projection.basis;
        kind = 'quotation';
      }
    }
  }
  if (!text.trim() || !basis.trim()) return null;
  return {
    text,
    pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: `public-${kind}:text` }] }],
    extractionVersion: `${normalized.parserVersion}:public-${kind}-1:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`,
    textOnly: true,
    basis,
  };
}
