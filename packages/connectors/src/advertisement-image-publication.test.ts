import assert from 'node:assert/strict';
import test from 'node:test';
import { advertisementCreativeImageIdentity } from './advertising-image-identity.js';
import { nativeAdvertisementImageCapture } from './advertisement-image-publication.js';
import type { SourceImageCandidate } from './types.js';

const sourceUrl = 'https://www.facebook.com/ads/library/?id=123456&country=KZ';
const imageUrl = 'https://scontent.example.fbcdn.net/v/t39.35426-6/123_456_789_n.jpg?stp=dst-jpg&oh=synthetic';
const hash = 'a'.repeat(64);
const candidate: SourceImageCandidate = { url: imageUrl,placement: 'advertisement',
  provenance: { sourceUrl,locator: `html:library-id:123456:native-creative:capture-sha256:${hash}:[data-saq-image-region]:0:img:0`,quote: imageUrl } };
const metadata = { id: '123456',transport: 'browser',creativeImageStatus: 'source_candidates',verifiedFilters: { country: 'KZ' },
  creativeImageIdentities: [advertisementCreativeImageIdentity('meta-ads',imageUrl)] };
const input = { sourceId: 'meta-ads',sourceUrl,metadata,candidate };

test('a captured native creative requires its own locator, frozen resource, real native ID and declared country filter',() => {
  assert.deepEqual(nativeAdvertisementImageCapture(input),{ creativeId: '123456',captureSha256: hash });
  assert.equal(nativeAdvertisementImageCapture({ ...input,metadata: { ...metadata,creativeImageIdentities: [] } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,metadata: { ...metadata,id: '654321' } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,metadata: { ...metadata,verifiedFilters: { country: 'RU' } } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,metadata: { ...metadata,transport: 'meta-library-api' } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,candidate: { ...candidate,placement: 'project_gallery' } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,candidate: { ...candidate,url: imageUrl.replace('123_456_789','111_222_333') } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,candidate: { ...candidate,provenance: { ...candidate.provenance,locator: 'html:library-id:123456:[data-saq-image-region]:0:img:0' } } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,candidate: { ...candidate,provenance: { ...candidate.provenance,sourceUrl: sourceUrl.replace('123456','654321') } } }),null);
});

test('a native card captured in the KZ library search keeps its actual capture URL without granting the whole search page',() => {
  const searchUrl = 'https://www.facebook.com/ads/library/?country=KZ&q=Matched%20Project&search_type=keyword_unordered';
  const captured = { ...candidate,provenance: { ...candidate.provenance,sourceUrl: searchUrl } };
  assert.deepEqual(nativeAdvertisementImageCapture({ ...input,candidate: captured }),{ creativeId: '123456',captureSha256: hash });
  for (const sourceUrl of [searchUrl.replace('country=KZ','country=US'),searchUrl.replace('country=KZ','country=KZ&id=654321'),
    searchUrl.replace('/ads/library/','/unrelated/'),searchUrl.replace('www.facebook.com','not-facebook.example')]) {
    assert.equal(nativeAdvertisementImageCapture({ ...input,candidate: { ...captured,provenance: { ...captured.provenance,sourceUrl } } }),null);
  }
  assert.equal(nativeAdvertisementImageCapture({ ...input,sourceUrl: searchUrl,candidate: captured }),null,'A search URL is not the canonical creative identity');
  assert.equal(nativeAdvertisementImageCapture({ ...input,candidate: { ...captured,provenance: { ...captured.provenance,
    locator: `html:library-id:654321:native-creative:capture-sha256:${hash}:[data-saq-image-region]:0:img:0` } } }),null);
});

test('native Google RPC creative proof is distinct from arbitrary browser or iframe image candidates',() => {
  const sourceUrl = 'https://adstransparency.google.com/advertiser/AR123/creative/CR456';
  const imageUrl = 'https://tpc.googlesyndication.com/simgad/123456';
  const candidate: SourceImageCandidate = { url: imageUrl,placement: 'advertisement',provenance: {
    sourceUrl: 'https://adstransparency.google.com/anji/_/rpc/LookupService/GetCreativeById',quote: imageUrl,
    locator: `json:creative:CR456:native-creative:1.5[*].3.2:capture-sha256:${hash}:[data-saq-image-region]:0:img:0`,
  } };
  const metadata = { id: 'CR456',transport: 'google-native-http',creativeImageStatus: 'source_candidates',verifiedFilters: { country: 'KZ' },creativeImageIdentities: [imageUrl] };
  const input = { sourceId: 'google-ads',sourceUrl,metadata,candidate };
  assert.deepEqual(nativeAdvertisementImageCapture(input),{ creativeId: 'CR456',captureSha256: hash });
  assert.equal(nativeAdvertisementImageCapture({ ...input,candidate: { ...candidate,provenance: { ...candidate.provenance,locator: `html:captured-frame:0:capture-sha256:${hash}:[data-saq-image-region]:0:img:0` } } }),null);
  assert.equal(nativeAdvertisementImageCapture({ ...input,sourceUrl: sourceUrl.replace('CR456','CR789') }),null);
});
