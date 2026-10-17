import assert from 'node:assert/strict';
import test from 'node:test';
import { AD_PREVIEW_POLICY_VERSION,adPreviewResultSchema,isSafeAdPreview } from './ad-preview-contracts.js';
import { IMAGE_REVIEW_MODEL } from './image-review-contracts.js';
import { NativeAdImageOcrEngine } from './ocr.js';

test('ad preview rejects unsafe, uncertain and malformed decisions without inventing photo scores',() => {
  const input = { model: IMAGE_REVIEW_MODEL,policyVersion: AD_PREVIEW_POLICY_VERSION,observedSha256: 'a'.repeat(64),reviewedAt: '2026-01-01T00:00:00.000Z',
    verdict: { safeForPublicAdPreview: true,confidence: 0.95,reason: 'Synthetic privacy decision' },usage: { inputTokens: null,outputTokens: null,costUsd: null } };
  assert.equal(isSafeAdPreview(adPreviewResultSchema.parse(input)),true);
  assert.equal(isSafeAdPreview(adPreviewResultSchema.parse({ ...input,verdict: { ...input.verdict,safeForPublicAdPreview: false } })),false);
  assert.equal(isSafeAdPreview(adPreviewResultSchema.parse({ ...input,verdict: { ...input.verdict,confidence: 0.79 } })),false);
  for (const verdict of [undefined,null,{}, { ...input.verdict,safeForPublicAdPreview: 'true' },{ ...input.verdict,beautyScore: 0 }]) {
    assert.equal(adPreviewResultSchema.safeParse({ ...input,verdict }).success,false);
  }
});

test('native image OCR refuses invalid inputs and never exposes a provider transcription in errors or warnings',async t=>{
  const engine=new NativeAdImageOcrEngine(338,600);
  assert.equal((await engine.extract({bytes:new Uint8Array([255,216,255,0]),mediaType:'image/jpeg',pageNumbers:[2]})).status,'failed');
  const environment={...process.env};
  const privateText='PRIVATE OCR RESPONSE — person@example.test';
  const gateway=t.mock.method(globalThis,'fetch',async()=>{
    return new Response(JSON.stringify({error:{message:privateText,type:'invalid_request_error'}}),{status:400,headers:{'content-type':'application/json'}});
  });
  try{
    process.env.ANALYSIS_API_KEY='synthetic-native-ocr-key';process.env.ANALYSIS_MODEL=IMAGE_REVIEW_MODEL;
    process.env.ANALYSIS_BASE_URL='http://127.0.0.1:8317/v1';process.env.ANALYSIS_EVE_URL='http://127.0.0.1:3002';
    const result=await engine.extract({bytes:new Uint8Array([255,216,255,0]),mediaType:'image/jpeg',pageNumbers:[1]});
    assert.equal(gateway.mock.callCount(),1);
    assert.deepEqual(result,{status:'failed',pages:[],parserVersion:'native-ad-image-ocr-1',warnings:[],message:'NATIVE_AD_OCR_FAILED'});
    assert.equal(JSON.stringify(result).includes(privateText),false);
  }finally{
    gateway.mock.restore();
    for(const key of Object.keys(process.env))if(!(key in environment))delete process.env[key];
    Object.assign(process.env,environment);
  }
});
