import type { SourceReadingContext } from '../../analysis-contracts/src/types.js';
import type { MaterialVersion } from '../../domain/src/index.js';
import { storage } from './storage.js';

interface StoredSourceReading {
  storageKey: string;
  contentHash: string;
  sourceVersionId: string;
  rawHash: string;
  significantHash: string;
  extractionVersion: string;
}

/** Only the explicitly AI-permitted extraction is saved here; public projections stay on MaterialVersion. */
export async function storeSourceReading(input: { text: string; sourceVersionId: string; rawHash: string; significantHash: string; extractionVersion: string }): Promise<StoredSourceReading> {
  const stored = await storage.put(Buffer.from(input.text, 'utf8'), 'private');
  return { storageKey: stored.key, contentHash: stored.hash, sourceVersionId: input.sourceVersionId, rawHash: input.rawHash, significantHash: input.significantHash, extractionVersion: input.extractionVersion };
}

export function withSourceReadingVersion(extractionVersion: string, reading: StoredSourceReading): string {
  return `${extractionVersion}:capture-1:${reading.rawHash}:private-reading-1:${reading.contentHash}`;
}

/** The caller checks current source AND capture AI permission before reading private storage. */
export async function loadSourceReading(materialId: string, version: MaterialVersion, sourceUrl: string | null): Promise<SourceReadingContext | null> {
  const value = version.metadata?.analysisInput;
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Неверное описание закрытого текста анализа');
  const reading = value as StoredSourceReading;
  if (typeof reading.storageKey !== 'string' || !reading.storageKey.startsWith('private/')
    || !/^[a-f0-9]{64}$/.test(reading.contentHash) || reading.storageKey.split('/').at(-1) !== reading.contentHash
    || reading.sourceVersionId !== version.sourceVersionId || reading.rawHash !== version.rawHash || reading.significantHash !== version.significantHash
    || typeof reading.extractionVersion !== 'string' || !reading.extractionVersion
    || !version.extractionVersion.startsWith(`${reading.extractionVersion}:`)
    || !version.extractionVersion.endsWith(`:private-reading-1:${reading.contentHash}`)) {
    throw new Error('Закрытый текст анализа не соответствует выбранной версии источника и извлечения');
  }
  const text = Buffer.from(await storage.get(reading.storageKey)).toString('utf8');
  const authors = Array.isArray(version.metadata?.authors)
    ? version.metadata.authors.filter((author): author is string => typeof author === 'string')
    : typeof version.metadata?.author === 'string' ? [version.metadata.author] : [];
  return { materialId, materialVersionId: version.id, sourceVersionId: version.sourceVersionId, extractionVersion: reading.extractionVersion, contentHash: reading.contentHash, sourceUrl, title: version.title, authors, text };
}
