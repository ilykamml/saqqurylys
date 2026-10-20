import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { validatePublicUrl } from '../../../packages/connectors/src/http.js';
import type { ResidentItemInput, ResidentMessageInput } from '../../../packages/db/src/resident-submissions.js';

const MAX_ITEMS = 20;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const URL_PATTERN = /https?:\/\/[^\s<>"']+/giu;
const trailingPunctuation = /[.,!?;:]+$/u;

function normalizeFilename(value: string | null): string | null {
  if (!value) return null;
  const leaf = basename(value.replaceAll('\\', '/')).normalize('NFKC').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 180).trim();
  return leaf && leaf !== '.' && leaf !== '..' ? leaf : null;
}

function urlsFrom(text: string): { urls: string[]; invalid: number } {
  const urls: string[] = [];
  let invalid = 0;
  for (const match of text.matchAll(new RegExp(URL_PATTERN.source, 'giu'))) {
    const candidate = match[0].replace(trailingPunctuation, '');
    if (!candidate) continue;
    try {
      const value = validatePublicUrl(candidate, undefined, 2048).href;
      urls.push(value);
    } catch {
      invalid++;
    }
  }
  return { urls: [...new Set(urls)], invalid };
}

export function buildResidentItems(messages: ResidentMessageInput[]): ResidentItemInput[] {
  const items: ResidentItemInput[] = [];
  const seenUrls = new Map<string, ResidentItemInput>();
  const ordered = [...messages].sort((left, right) => left.messageId - right.messageId);
  for (const message of ordered) {
    const text = message.text.trim();
    const { urls, invalid } = urlsFrom(message.text);
    const provenance = { sourceMessageIds: [message.messageId], mediaGroupIds: message.mediaGroupId ? [message.mediaGroupId] : [] };
    const assertion = text && (!urls.length || text.replace(URL_PATTERN, '').trim().length > 0);
    if (assertion) items.push({ id: randomUUID(), kind: 'appeal', payload: { ...provenance, text: message.text } });
    for (const url of urls) {
      const existing = seenUrls.get(url);
      if (existing) {
        const ids = existing.payload.sourceMessageIds as number[];
        if (!ids.includes(message.messageId)) ids.push(message.messageId);
        if (message.mediaGroupId) {
          const groups = existing.payload.mediaGroupIds as string[];
          if (!groups.includes(message.mediaGroupId)) groups.push(message.mediaGroupId);
        }
      } else {
        const item = { id: randomUUID(), kind: 'url' as const, payload: { ...provenance, url } };
        seenUrls.set(url, item);
        items.push(item);
      }
    }
    for (const media of message.media) {
      const payload = { ...provenance, fileId: media.fileId, fileUniqueId: media.uniqueId,
        fileName: normalizeFilename(media.fileName), contentType: media.contentType, fileSize: media.fileSize };
      if (media.fileSize !== null && media.fileSize > MAX_FILE_BYTES) {
        items.push({ id: randomUUID(), kind: 'document', status: 'rejected', resultCode: 'FILE_TOO_LARGE',
          payload: { ...provenance, fileName: payload.fileName } });
      } else items.push({ id: randomUUID(), kind: 'document', payload });
    }
    for (let index = 0; index < invalid; index++) items.push({ id: randomUUID(), kind: 'url', status: 'rejected',
      resultCode: 'URL_NOT_ALLOWED', payload: provenance });
  }
  if (items.length > MAX_ITEMS) throw new Error('RESIDENT_ITEM_LIMIT');
  return items;
}

export const residentFileLimit = MAX_FILE_BYTES;
