import { advertisementCreativeImageIdentity } from './advertising-image-identity.js';
import { validatePublicUrl } from './http.js';
import type { SourceImageCandidate } from './types.js';

/** A native creative locator and frozen resource identity, never a source-wide display grant. */
export function nativeAdvertisementImageCapture(input: {
  sourceId: string; sourceUrl: string; metadata: Record<string,unknown>; candidate: SourceImageCandidate;
}): { creativeId: string; captureSha256: string } | null {
  const { sourceId,sourceUrl,metadata,candidate } = input;
  const filters = metadata.verifiedFilters;
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) || !('country' in filters) || filters.country !== 'KZ') return null;
  if (sourceId !== 'meta-ads' && sourceId !== 'google-ads' || candidate.placement !== 'advertisement'
    || metadata.creativeImageStatus !== 'source_candidates' || !Array.isArray(metadata.creativeImageIdentities)
    || metadata.creativeImageIdentities.length > 100 || typeof metadata.id !== 'string') return null;
  try {
    const url = validatePublicUrl(sourceUrl);
    const origin = validatePublicUrl(candidate.provenance.sourceUrl);
    const image = validatePublicUrl(candidate.url);
    const literal = candidate.provenance.quote;
    if (!literal || new URL(literal,origin).toString() !== image.toString()
      || !metadata.creativeImageIdentities.includes(advertisementCreativeImageIdentity(sourceId,image.toString()))) return null;
    if (sourceId === 'meta-ads') {
      if (!/^\d{3,30}$/u.test(metadata.id) || url.protocol !== 'https:' || origin.protocol !== 'https:'
        || !/^(?:www\.)?facebook\.com$/u.test(url.hostname) || !/^(?:www\.)?facebook\.com$/u.test(origin.hostname)
        || !/^\/ads\/library\/?$/u.test(url.pathname) || !/^\/ads\/library\/?$/u.test(origin.pathname)
        || url.searchParams.get('id') !== metadata.id || origin.searchParams.get('country') !== 'KZ'
        || origin.searchParams.has('id') && origin.searchParams.get('id') !== metadata.id
        || metadata.transport !== 'browser' && metadata.transport !== 'meta-ready-collector') return null;
      const match = metadata.transport === 'meta-ready-collector'
        ? /^json:meta-ad:(\d{3,30}):creative:\d+:(?:image_url|thumbnail_url):capture-sha256:([a-f0-9]{64})$/u.exec(candidate.provenance.locator)
        : /^html:library-id:(\d{3,30}):native-creative:capture-sha256:([a-f0-9]{64}):\[data-saq-image-region\]:\d+:/u.exec(candidate.provenance.locator);
      return match?.[1] === metadata.id ? { creativeId: metadata.id,captureSha256: match[2]! } : null;
    }
    if (!/^CR\d+$/u.test(metadata.id) || url.origin !== 'https://adstransparency.google.com'
      || !new RegExp(`/creative/${metadata.id}$`,'u').test(url.pathname)
      || origin.origin !== 'https://adstransparency.google.com' || origin.pathname !== '/anji/_/rpc/LookupService/GetCreativeById'
      || metadata.transport !== 'google-native-http') return null;
    const match = /^json:creative:(CR\d+):native-creative:1\.5\[\*\]\.3\.2:capture-sha256:([a-f0-9]{64}):\[data-saq-image-region\]:\d+:/u.exec(candidate.provenance.locator);
    return match?.[1] === metadata.id ? { creativeId: metadata.id,captureSha256: match[2]! } : null;
  } catch { return null; }
}
