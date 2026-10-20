import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DelayedError, Worker } from 'bullmq';
import { APICallError } from 'ai';
import Redis from 'ioredis';
import { z } from 'zod';
import { requireRedisUrl, getActiveDataset } from '../../../packages/config/src/index.js';
import { validatePublicUrl } from '../../../packages/connectors/src/http.js';
import { canonicalUrl } from '../../../packages/connectors/src/hash.js';
import { isInstagramPost } from '../../../packages/connectors/src/instagram-post.js';
import type { NormalizedSourceRecord, SourceImageCandidate, SourceTarget } from '../../../packages/connectors/src/types.js';
import { nativeAdvertisementImageCapture } from '../../../packages/connectors/src/advertisement-image-publication.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import { mayUseMaterialInAi } from '../../../packages/db/src/ai-permissions.js';
import type { IngestSourceResult } from '../../../packages/db/src/ingest.js';
import { claimImageReview, completeImageReview, failImageReview, persistImageCandidateJob, readImageCollectionContext,
  readImageJobOrigins, readImageReferenceAssets, saveCanonicalImage, saveImageDisplayDerivative, readImageDisplayDerivative, setImageOriginStatus,
  claimNativeAdPreviewReview, completeNativeAdPreviewReview, failNativeAdPreviewReview, readNativeAdPreviewJobContext, readNativeAdImageOcrContexts } from '../../../packages/db/src/image-repository.js';
import type { CanonicalImageResult } from '../../../packages/db/src/image-repository.js';
import { enqueueSavedNativeGalleryPolicyReviews, readCurrentNativeGalleryOrigin, readSavedNativeGalleryPolicyReview } from '../../../packages/db/src/image-review-scheduling.js';
import { createJobInState, IMAGES_QUEUE, setJobState } from '../../../packages/db/src/queue.js';
import { readJob } from '../../../packages/db/src/reads.js';
import { emptyState, mutateState, readState } from '../../../packages/db/src/state.js';
import { storage } from '../../../packages/db/src/storage.js';
import { isDatabaseConnectionError } from '../../../packages/db/src/client.js';
import { loadProjectLocationWitnesses } from '../../../packages/db/src/project-location-witness.js';
import { loadTargetWebPresence } from '../../../packages/db/src/web-presence.js';
import { enqueuePublicDocumentPreview, enqueueInternalDocumentPreview } from '../../../packages/db/src/document-previews.js';
import { prepareImageForReview } from '../../../packages/images/src/index.js';
import { reviewProjectImage } from '../../analysis/src/image-review.js';
import { IMAGE_REVIEW_MODEL, IMAGE_REVIEW_POLICY_VERSION, PROJECT_GALLERY_IMAGE_CATEGORIES, type ImageReviewInput, type ImageReviewResult } from '../../analysis/src/image-review-contracts.js';
import { AD_PREVIEW_POLICY_VERSION, isSafeAdPreview, type AdPreviewResult } from '../../analysis/src/ad-preview-contracts.js';
import { reviewNativeAdPreview } from '../../analysis/src/ad-preview-review.js';
import { createConnectorContext } from './context.js';
import { collectDocumentPreviewJob } from './document-previews.js';

const imageTypes = ['image/jpeg','image/png','image/webp'] as const;
const maxImageBytes = 20 * 1024 * 1024;

const observedInstagramPostSchema = z.object({
  acquisition: z.object({ tool: z.literal('yt-dlp'),format: z.literal('instagram-post-1'),publisherHtmlObtained: z.literal(false) }),
  instagramPost: z.object({
    schema: z.literal('instagram-post-1'),tool: z.literal('yt-dlp'),sourceUrl: z.string().url(),
    caption: z.string().max(12_000),channel: z.string().max(200).nullable(),
    cover: z.object({ url: z.string().url() }),
  }),
});

function imageDependencyUnavailable(error: unknown): boolean {
  return isDatabaseConnectionError(error)
    || APICallError.isInstance(error) && error.isRetryable && (error.statusCode === 502 || error.statusCode === 503 || error.statusCode === 504);
}

function collectionImageUrl(value: string): string {
  const url = validatePublicUrl(value);
  if ([...url.searchParams.keys()].some(name => /token|secret|password|cookie|session|auth|api.?key|credential/i.test(name))) {
    throw new Error('Изображения с учётными данными в URL не загружаются');
  }
  return url.toString();
}

const imageCollectionVersion = 'observed-public-bytes-1';

/** A refresh, a cached image job and a new privacy review all use this same terminal-safe durable enqueue. */
export async function enqueueNativeAdImageOcr(materialId: string|null,sourceVersionId: string,imageId?: string): Promise<number> {
  const contexts = await readNativeAdImageOcrContexts({ ...(materialId?{materialId}:{}),sourceVersionId,...(imageId?{imageId}:{}) });
  if (!contexts.length) return 0;
  return mutateState(state => {
    let added = 0;
    for (const context of contexts) {
      const key = `native-ad-image-ocr-${createHash('sha256').update(JSON.stringify([
        context.sourceId,context.nativeId,context.sourceVersionId,context.observedSha256,IMAGE_REVIEW_MODEL,'native-ad-image-ocr-1',
      ])).digest('hex')}`;
      if (state.jobs.some(job=>job.idempotencyKey===key)) continue;
      createJobInState(state,{ kind: 'extract',key,sourceId: context.sourceId,subject: { type: 'material',id: context.materialId },
        regionId: state.projects.find(project=>project.id===context.projectId)?.cityId,inputVersionIds: [sourceVersionId],
        payload: { purpose: 'native_ad_image_quotation',materialId: context.materialId,materialVersionId: context.materialVersionId,sourceVersionId,
          imageId: context.imageId,observedSha256: context.observedSha256,ocrPolicyVersion: 'native-ad-image-ocr-1',model: IMAGE_REVIEW_MODEL } });
      added++;
    }
    return added;
  },{ scope: { materialIds: [...new Set(contexts.map(context=>context.materialId))] } });
}

/** Only enqueue SQL work here: collection never waits for binary derivatives or visual review. */
export async function enqueueImageCandidates(input: { normalized: NormalizedSourceRecord; saved: IngestSourceResult; target?: SourceTarget; researchRequestId?: string }): Promise<number> {
  const { normalized, saved, target } = input;
  if (normalized.identity?.status === 'unrelated') return 0;
  if ((normalized.kind === 'document' || normalized.metadata.publicDocument)) {
    await enqueuePublicDocumentPreview(saved.materialId,saved.sourceVersionId);
    await enqueueInternalDocumentPreview(saved.materialId,saved.sourceVersionId);
  }
  if ((normalized.sourceId==='meta-ads'||normalized.sourceId==='google-ads')) {
    await enqueueNativeAdImageOcr(saved.materialId,saved.sourceVersionId);
  }
  if (!normalized.imageCandidates?.length) return 0;
  const projectId = saved.projectId ?? target?.projectId;
  if (!projectId) return 0;
  const context = await readImageCollectionContext(projectId,normalized.sourceId,saved.sourceVersionId);
  if (!context) return 0;
  if (normalized.metadata.facebookPhoto && (context.project.archivedAt || context.project.redirectedTo || context.project.id !== projectId)) return 0;
  const ownSiteProof = ['public-web-search','project-documents'].includes(context.source.adapterId)
    ? (await loadTargetWebPresence({ projectId })).verifiedProjectWebsiteCaptures?.some(proof =>
      proof.sourceId === normalized.sourceId && proof.sourceVersionId === saved.sourceVersionId
      && proof.rawHash === normalized.rawHash && proof.url === normalized.url) === true
    : false;
  const identityStatus = normalized.identity?.status === 'matched' && normalized.identity.subject?.type === 'project' && normalized.identity.subject.id === projectId
    || !normalized.identity && !!saved.projectId && normalized.kind === 'project' && !!normalized.project || ownSiteProof ? 'matched' : 'ambiguous';
  // Media-only identity deliberately has no facts-bearing project projection.
  // Trust only the current persisted association and a still-current independent
  // witness, not a caller-provided scope flag or immutable pre-review source metadata.
  let mediaOnlyGallery = false;
  if (identityStatus === 'matched' && normalized.kind === 'project' && !normalized.project
    && normalized.metadata.projectLocationScope === 'project_media_only') {
    const state = await readState({ materialIds: [saved.materialId] });
    const material = state.materials.find(item => item.id === saved.materialId && item.sourceId === normalized.sourceId);
    const version = material?.versions.find(item => item.id === material.currentVersionId
      && item.sourceVersionId === saved.sourceVersionId && item.rawHash === normalized.rawHash);
    const today = new Date().toISOString().slice(0,10);
    const bound = material?.links.some(link => link.confirmed && link.subject.type === 'project'
      && link.subject.id === projectId && link.partIds.length === 0 && link.basis.startsWith('auto:source-identity:')
      && (!link.validFrom || link.validFrom <= today) && (!link.validTo || link.validTo >= today));
    if (version?.metadata?.projectLocationScope === 'project_media_only' && bound) {
      const witnesses = await loadProjectLocationWitnesses({ projectId, projectName: context.project.name,
        projectAliases: context.project.formerNames, city: context.project.city, address: context.project.address });
      const retained = version.metadata.projectLocationWitnesses;
      mediaOnlyGallery = Array.isArray(retained) && witnesses.some(witness =>
        retained.some(proof => isDeepStrictEqual(proof,witness)));
    }
  }
  const nativeProjectGallery = identityStatus === 'matched'
    && (normalized.kind === 'project' && (!!normalized.project || mediaOnlyGallery) || ownSiteProof);
  const aiUsePermitted = mayUseMaterialInAi(context.source,normalized.metadata);
  const publicSource = ['homeportal-search','homeportal-detail','krisha-projects','google-news','gov-publications','public-web-search','project-documents'].includes(context.source.adapterId);
  const credentials = createConnectorContext(context.source).credentials;
  const anonymous = !credentials?.apiKey && !credentials?.bearerToken && !credentials?.cookie;
  const publicDisplayPermitted = context.source.config.publicImages !== false && normalized.metadata.publicImagesPermitted !== false
    && (publicSource && identityStatus === 'matched' && anonymous
      || context.source.config.publicDisplay === true && normalized.metadata.publicDisplayPermitted !== false);
  const advertisementPreview = normalized.sourceId === 'meta-ads' || normalized.sourceId === 'google-ads';
  const reviewPolicy = advertisementPreview ? AD_PREVIEW_POLICY_VERSION : IMAGE_REVIEW_POLICY_VERSION;
  const groups = new Map<string,SourceImageCandidate[]>();
  for (const candidate of normalized.imageCandidates) {
    let url: string;
    try { url = collectionImageUrl(candidate.url); }
    catch { continue; } // Unsafe/non-HTTP candidates cannot become fetch tasks.
    const group = groups.get(url) ?? [];
    group.push({ ...candidate, url });
    groups.set(url,group);
  }
  let count = 0;
  const slot = new Date().toISOString().slice(0,10);
  for (const [url,candidates] of groups) {
    const groupPublicDisplayPermitted = advertisementPreview
      ? context.source.config.publicImages !== false && normalized.metadata.publicImagesPermitted !== false && anonymous && identityStatus === 'matched'
        && candidates.every(candidate => nativeAdvertisementImageCapture({ sourceId: normalized.sourceId,sourceUrl: normalized.url,metadata: normalized.metadata,candidate })?.captureSha256 === normalized.rawHash)
      : publicDisplayPermitted;
    const key = `image-${createHash('sha256').update(JSON.stringify([imageCollectionVersion,saved.sourceVersionId,url,projectId,slot,identityStatus,nativeProjectGallery,aiUsePermitted,groupPublicDisplayPermitted,IMAGE_REVIEW_MODEL,reviewPolicy])).digest('hex')}`;
    const job = createJobInState(emptyState(getActiveDataset()), { kind: 'fetch', key, subject: { type: 'project', id: projectId }, sourceId: normalized.sourceId,
      regionId: context.project.cityId, inputVersionIds: [saved.sourceVersionId], payload: { operation: 'image', projectId, sourceVersionId: saved.sourceVersionId, imageUrl: url, collectionSlot: slot,
        ...(input.researchRequestId ? { researchRequestId: input.researchRequestId } : {}),
        ...(normalized.metadata.facebookPhoto ? { nativeFacebookPhoto: true } : {}),
        ...(advertisementPreview ? { reviewPurpose: 'advertisement_preview' } : {}) } });
    if (await persistImageCandidateJob({ job, projectId, sourceVersionId: saved.sourceVersionId, sourceUrl: normalized.url, candidates,
      identityStatus, nativeProjectGallery, aiUsePermitted, publicDisplayPermitted: groupPublicDisplayPermitted,
      observedAt: normalized.fetchedAt })) count++;
  }
  return count;
}

export function isImageCollectionJob(job: DurableJob): boolean {
  return job.kind === 'fetch' && job.payload.operation === 'image';
}

export async function collectImageJob(received: DurableJob, signal?: AbortSignal): Promise<unknown> {
  if (!isImageCollectionJob(received)) throw new Error('Задание не относится к очереди изображений');
  const job = await readJob(received.id);
  if (!job || !isImageCollectionJob(job)) throw new Error('Сохранённое задание изображения не найдено');
  if (job.cancelRequested || job.status === 'cancelled') {
    await setJobState(job.id,{ status: 'cancelled' });
    return { status: 'cancelled' };
  }
  if (job.payload.purpose === 'document_preview') return collectDocumentPreviewJob(job,signal);
  const advertisementPreview = job.sourceId === 'meta-ads' || job.sourceId === 'google-ads';
  const reviewPolicy = advertisementPreview ? AD_PREVIEW_POLICY_VERSION : IMAGE_REVIEW_POLICY_VERSION;
  const result = job.result;
  if (job.status === 'completed' && result && typeof result === 'object' && !Array.isArray(result)
    && 'model' in result && result.model === IMAGE_REVIEW_MODEL
    && 'policyVersion' in result && result.policyVersion === reviewPolicy) {
    if (advertisementPreview && typeof job.payload.sourceVersionId==='string') {
      await enqueueNativeAdImageOcr(null,job.payload.sourceVersionId);
    }
    return result;
  }
  let review: { projectId: string; assetId: string; token: string; advertisementPreview?: boolean } | undefined;
  try {
    signal?.throwIfAborted();
    await setJobState(job.id,{ status: 'running', stage: 'image_download', progress: 5, error: null });
    const savedReview = job.payload.purpose === 'image_policy_review' ? await readSavedNativeGalleryPolicyReview(job) : null;
    if (job.payload.purpose === 'image_policy_review' && !savedReview) {
      const result = { status: 'needs_configuration',purpose: 'image_policy_review' };
      await setJobState(job.id,{ status: 'needs_configuration',stage: 'image_review_origin',
        error: 'Сохранённая фотография больше не принадлежит текущей разрешённой native-галерее ЖК',result });
      return result;
    }
    const origins = savedReview?.origins ?? await readImageJobOrigins(job.id);
    const origin = origins[0];
    if (!origin || !job.sourceId || job.subject?.type !== 'project' || origin.projectId !== job.subject.id
      || origins.some(item => item.projectId !== origin.projectId || item.sourceVersionId !== origin.sourceVersionId || item.imageUrl !== origin.imageUrl)) {
      throw new Error('Происхождение изображения не соответствует сохранённому заданию');
    }
    const permittedOrigins = origins.filter(item => item.aiUsePermitted);
    const context = await readImageCollectionContext(origin.projectId,job.sourceId,origin.sourceVersionId);
    if (!context) throw new Error('ЖК или версия источника изображения больше не доступны для сбора');
    const adContext = advertisementPreview ? await readNativeAdPreviewJobContext(job.id,origins.map(item => item.id)) : null;
    if (advertisementPreview && !adContext) {
      const message = 'Текущее публичное происхождение конкретного native-креатива не подтверждено';
      await setImageOriginStatus(job.id,'blocked',message);
      const result = { status: 'needs_configuration',purpose: 'advertisement_preview' };
      await setJobState(job.id,{ status: 'needs_configuration',stage: 'image_ad_origin',error: message,result });
      return result;
    }
    let bytes: Uint8Array;
    let canonical: CanonicalImageResult;
    if (savedReview) {
      bytes = await storage.get(savedReview.asset.storageKey);
      if (bytes.byteLength !== savedReview.asset.byteLength || createHash('sha256').update(bytes).digest('hex') !== savedReview.asset.sha256) {
        throw new Error('Сохранённые байты изображения не соответствуют исходному SHA-256 и размеру');
      }
      canonical = { asset: savedReview.asset,duplicate: true,method: 'stored-sha256',score: 1 };
    } else {
      const connector = createConnectorContext(context.source,signal);
      if (!connector.http) throw new Error('HTTP-клиент источника не настроен');
      const imageUrl = collectionImageUrl(origin.imageUrl);
      const url = new URL(imageUrl);
      const sourceOrigin = context.source.baseUrl ? new URL(context.source.baseUrl).origin : null;
      const privateHeaders: Record<string,string> = {};
      // A source credential is scoped to its exact HTTPS origin, never to an image CDN or a redirect there.
      if (url.protocol === 'https:' && url.origin === sourceOrigin) {
        if (connector.credentials?.bearerToken) privateHeaders.authorization = `Bearer ${connector.credentials.bearerToken}`;
        if (connector.credentials?.apiKey) privateHeaders['x-api-key'] = connector.credentials.apiKey;
        if (connector.credentials?.cookie) privateHeaders.cookie = connector.credentials.cookie;
      }
      const authenticated = Object.keys(privateHeaders).length > 0;
      const fetched = await connector.http.request(imageUrl,{ signal, headers: { accept: imageTypes.join(', ') }, acceptedMediaTypes: [...imageTypes],
        limits: { maxBytes: maxImageBytes, timeoutMs: 45_000, maxRedirects: 3 },
        ...(authenticated ? { allowedHosts: [url.hostname], authentication: { origin: url.origin, headers: privateHeaders } } : {}) });
      signal?.throwIfAborted();
      if (fetched.access.status !== 'available' || !fetched.document) throw new Error(`Изображение недоступно: ${fetched.access.message}`);
      bytes = fetched.document.body;
      const mime = fetched.document.contentType;
      const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      const png = bytes.length >= 8 && Buffer.from(bytes.buffer,bytes.byteOffset,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
      const webp = bytes.length >= 12 && Buffer.from(bytes.buffer,bytes.byteOffset,4).toString('ascii') === 'RIFF'
        && Buffer.from(bytes.buffer,bytes.byteOffset+8,4).toString('ascii') === 'WEBP';
      if (!bytes.length || bytes.length > maxImageBytes || !(mime === 'image/jpeg' && jpeg || mime === 'image/png' && png || mime === 'image/webp' && webp)) {
        throw new Error('MIME и сигнатура изображения не совпадают либо превышен лимит размера');
      }
      await setJobState(job.id,{ stage: 'image_deduplication', progress: 20 });
      canonical = await saveCanonicalImage({ bytes, mediaType: mime as typeof imageTypes[number], originIds: origins.map(item => item.id), anonymous: !authenticated,
        deduplication: adContext && !authenticated ? 'exact-sha256' : undefined },signal);
    }
    if (!savedReview) {
      const nativeCandidate = permittedOrigins.find(item => item.nativeProjectGallery && item.placement === 'project_gallery' && item.identityStatus === 'matched');
      const ownSiteFastPath = nativeCandidate && ['public-web-search','project-documents'].includes(context.source.adapterId)
        ? (await loadTargetWebPresence({ projectId: origin.projectId })).verifiedProjectWebsiteCaptures?.some(proof =>
          proof.sourceId === nativeCandidate.sourceId && proof.sourceVersionId === nativeCandidate.sourceVersionId
          && proof.url === nativeCandidate.sourceUrl) === true
        : false;
      if (nativeCandidate && (['homeportal-search','homeportal-detail','krisha-projects'].includes(context.source.adapterId) || ownSiteFastPath)
        && origin.publicDisplayPermitted && mayUseMaterialInAi(context.source,context.metadata ?? {})) {
        const prepared = await prepareImageForReview(bytes,signal);
        if (Math.max(prepared.width,prepared.height) < 720) {
          await setImageOriginStatus(job.id,'blocked','Изображение меньше минимального размера для показа');
          const completed = { status: 'completed',purpose: 'native_gallery_pending_review',assetId: canonical.asset.id,
            observedSha256: createHash('sha256').update(bytes).digest('hex'),displayable: false,reviewQueued: false };
          await setJobState(job.id,{ status: 'completed',stage: 'image_complete',progress: 100,error: null,result: completed,costUsd: 0 });
          return completed;
        }
        const observedSha256 = createHash('sha256').update(bytes).digest('hex');
        await saveImageDisplayDerivative({ assetId: canonical.asset.id,observedSha256,bytes: prepared.bytes,width: prepared.width,height: prepared.height });
        const completed = { status: 'completed',purpose: 'native_gallery_pending_review',assetId: canonical.asset.id,
          observedSha256,displayable: true };
        await setJobState(job.id,{ status: 'completed',stage: 'image_complete',progress: 100,error: null,result: completed,costUsd: 0 });
        await enqueueSavedNativeGalleryPolicyReviews();
        return completed;
      }
    }
    if (!permittedOrigins.length || !mayUseMaterialInAi(context.source,context.metadata ?? {})) {
      const message = 'Использование изображения в ИИ не разрешено настройками источника';
      if (!savedReview) await setImageOriginStatus(job.id,'blocked',message);
      const result = { status: 'needs_configuration', assetId: canonical.asset.id, duplicate: canonical.duplicate };
      await setJobState(job.id,{ status: 'needs_configuration', stage: 'image_ai_permission', progress: 40, error: message, result });
      return result;
    }
    await setJobState(job.id,{ stage: 'image_review', progress: 45 });
    if (adContext) {
      const observedSha256 = createHash('sha256').update(bytes).digest('hex');
      const claim = await claimNativeAdPreviewReview(origin.projectId,canonical.asset.id,permittedOrigins[0]!.id,observedSha256);
      if (claim.status === 'busy') {
        await setJobState(job.id,{ status: 'queued',stage: 'image_review_waiting',nextRunAt: claim.retryAt });
        return { status: 'waiting',retryAt: claim.retryAt,assetId: canonical.asset.id };
      }
      let result: AdPreviewResult;
      if (claim.status === 'cached') result = claim.result;
      else {
        review = { projectId: origin.projectId,assetId: canonical.asset.id,token: claim.token,advertisementPreview: true };
        // Review the actual observed creative, never a visually similar private canonical crop.
        const prepared = await prepareImageForReview(bytes,signal);
        result = await reviewNativeAdPreview({ image: { bytes: prepared.bytes,mediaType: prepared.mediaType },
          observedSha256,sourceId: origin.sourceId,creativeId: adContext.creativeId },signal);
        await completeNativeAdPreviewReview(origin.projectId,canonical.asset.id,claim.token,result);
        review = undefined;
      }
      await setImageOriginStatus(job.id,'reviewed');
      const completed = { status: 'completed',purpose: 'advertisement_preview',assetId: canonical.asset.id,observedSha256,
        duplicate: canonical.duplicate,matchMethod: canonical.method,accepted: isSafeAdPreview(result),
        safeForPublicAdPreview: result.verdict.safeForPublicAdPreview,privacyConfidence: result.verdict.confidence,
        reviewCached: claim.status === 'cached',model: result.model,policyVersion: result.policyVersion };
      await setJobState(job.id,{ status: 'completed',stage: 'image_complete',progress: 100,error: null,result: completed,
        costUsd: claim.status === 'cached' ? 0 : result.usage.costUsd });
      if (completed.accepted) {
        await enqueueNativeAdImageOcr(null,origin.sourceVersionId,canonical.asset.id);
      }
      return completed;
    }
    const referenceAssets = await readImageReferenceAssets(context.project.id,canonical.asset.id);
    const projectContext = { id: context.project.id, name: context.project.name, city: context.project.city, address: context.project.address,
      developerNames: [...new Set([context.project.companyName,...context.project.participants.filter(item => item.role === 'developer' || item.role === 'authorized_company').map(item => item.legalEntityName)])].filter(name => name && name !== 'Компания не установлена') };
    const nativeOrigin = savedReview?.origins.find(item => item.nativeProjectGallery && item.placement === 'project_gallery' && item.identityStatus === 'matched')
      ?? (!savedReview && permittedOrigins.some(item => item.nativeProjectGallery && item.placement === 'project_gallery' && item.identityStatus === 'matched')
        ? await readCurrentNativeGalleryOrigin(origin.projectId,canonical.asset.id) : null);
    const reviewOrigins = nativeOrigin ? [nativeOrigin] : permittedOrigins;
    const reviewOrigin = reviewOrigins[0]!;
    const caption = [...new Set(reviewOrigins.flatMap(item => item.caption ? [item.caption] : []))].sort().join('\n');
    const alt = [...new Set(reviewOrigins.flatMap(item => item.alt ? [item.alt] : []))].sort().join('\n');
    // Reload qualified native discovery instead of trusting a traversal record or
    // treating a source-reported website as confirmed project/image ownership.
    const post = observedInstagramPostSchema.safeParse(context.metadata);
    const exactObservedPost = post.success && isInstagramPost(reviewOrigin.sourceUrl)
      && canonicalUrl(post.data.instagramPost.sourceUrl) === canonicalUrl(reviewOrigin.sourceUrl)
      && post.data.instagramPost.cover.url === reviewOrigin.imageUrl;
    let sourceReportedWebsite: ImageReviewInput['origin']['sourceReportedWebsite'];
    if (exactObservedPost) {
      const presence = await loadTargetWebPresence({ projectId: context.project.id });
      const candidate = presence.websiteCandidates?.find(item => canonicalUrl(item.url) === canonicalUrl(reviewOrigin.sourceUrl));
      if (candidate) sourceReportedWebsite = { ...candidate,relation: 'source_reported_destination_not_ownership' };
    }
    const originEvidence = { sourceId: reviewOrigin.sourceId, sourceUrl: reviewOrigin.sourceUrl, placement: reviewOrigin.placement,
      identityStatus: reviewOrigin.identityStatus, nativeProjectGallery: reviewOrigin.nativeProjectGallery,
      ...(caption ? { caption } : {}), ...(alt ? { alt } : {}) };
    const qualifiedOriginEvidence = { ...originEvidence,
      ...(exactObservedPost ? { observedPost: { caption: post.data.instagramPost.caption,channel: post.data.instagramPost.channel } } : {}),
      ...(sourceReportedWebsite ? { sourceReportedWebsite } : {}) };
    // A verified better variant changes the reviewed pixels/quality, not source identity.
    const contextHash = createHash('sha256').update(JSON.stringify({ project: projectContext, origin: qualifiedOriginEvidence,
      imageSha256: canonical.asset.sha256, references: referenceAssets.map(asset => asset.sha256) })).digest('hex');
    const claim = await claimImageReview(origin.projectId,canonical.asset.id,reviewOrigin.id,contextHash,
      savedReview ? { reopenChangedContext: job.payload.refreshProvenance === true } : undefined);
    if (claim.status === 'busy') {
      await setJobState(job.id,{ status: 'queued', stage: 'image_review_waiting', nextRunAt: claim.retryAt });
      return { status: 'waiting', retryAt: claim.retryAt, assetId: canonical.asset.id };
    }
    let result: ImageReviewResult;
    if (claim.status === 'cached') result = claim.result;
    else {
      review = { projectId: origin.projectId, assetId: canonical.asset.id, token: claim.token };
      const original = canonical.asset.sha256 === createHash('sha256').update(bytes).digest('hex')
        ? bytes : await storage.get(canonical.asset.storageKey);
      const observedSha256 = createHash('sha256').update(bytes).digest('hex');
      const display = nativeOrigin ? await readImageDisplayDerivative(canonical.asset.id,observedSha256) : null;
      const prepared = display ?? await prepareImageForReview(original,signal);
      const references: { bytes: Uint8Array; mediaType: 'image/jpeg' }[] = [];
      for (const reference of referenceAssets) {
        const thumbnail = await prepareImageForReview(await storage.get(reference.storageKey),signal);
        references.push({ bytes: thumbnail.bytes, mediaType: thumbnail.mediaType });
      }
      result = await reviewProjectImage({ image: { bytes: prepared.bytes, mediaType: prepared.mediaType },
        project: projectContext, origin: qualifiedOriginEvidence,
        ...(references.length ? { references } : {}) },signal);
      await completeImageReview(origin.projectId,canonical.asset.id,claim.token,result);
      review = undefined;
    }
    if (!savedReview) await setImageOriginStatus(job.id,'reviewed');
    const completed = { status: 'completed', assetId: canonical.asset.id, duplicate: canonical.duplicate, matchMethod: canonical.method,
      accepted: result.verdict.relevance === 'project' && PROJECT_GALLERY_IMAGE_CATEGORIES.includes(result.verdict.category) && result.verdict.displayQuality !== 'low_quality'
        && Math.max(canonical.asset.width,canonical.asset.height)>=640 && Math.min(canonical.asset.width,canonical.asset.height)>=320,
      category: result.verdict.category, beautyScore: result.verdict.beautyScore,
      relevance: result.verdict.relevance, reviewCached: claim.status === 'cached', model: result.model, policyVersion: result.policyVersion };
    await setJobState(job.id,{ status: 'completed', stage: 'image_complete', progress: 100, error: null, result: completed,
      costUsd: claim.status === 'cached' ? 0 : result.usage.costUsd });
    return completed;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Ошибка обработки изображения';
    const current = await readJob(job.id);
    if (current?.status === 'completed') return current.result;
    const cancelled = current?.cancelRequested || current?.status === 'cancelled';
    const interrupted = signal?.aborted || imageDependencyUnavailable(error);
    if (review?.advertisementPreview) await failNativeAdPreviewReview(review.projectId,review.assetId,review.token,message);
    else if (review) await failImageReview(review.projectId,review.assetId,review.token,message);
    if (!cancelled && !interrupted && /\bANALYSIS_PROVIDER_QUOTA\b/u.test(message)) {
      const blocked = 'ANALYSIS_PROVIDER_QUOTA: квота заданной модели исчерпана. Изображение сохранено, но не проверено и не опубликовано. Повтор доступен оператору после восстановления квоты.';
      if (job.payload.purpose !== 'image_policy_review') await setImageOriginStatus(job.id,'blocked',blocked);
      const result = { status: 'needs_configuration',code: 'model_provider_quota_exhausted',retryable: true };
      await setJobState(job.id,{ status: 'needs_configuration',stage: 'image_provider_quota',error: blocked,result });
      return result;
    }
    if ((!interrupted || cancelled) && job.payload.purpose !== 'image_policy_review') await setImageOriginStatus(job.id,'failed',message);
    await setJobState(job.id,{ status: cancelled ? 'cancelled' : interrupted ? 'queued' : 'failed', error: message,
      ...(interrupted && !cancelled ? { nextRunAt: new Date(Date.now()+15_000).toISOString() } : {}) });
    throw error;
  }
}

/** A dedicated worker owns slow image/model work; source worker concurrency is unaffected. */
export function startImageWorker(): Worker {
  const connection = new Redis(requireRedisUrl(),{ maxRetriesPerRequest: null });
  const shutdown = new AbortController();
  const worker = new Worker(IMAGES_QUEUE,async (queued,token) => {
    const stored = await readJob(String(queued.data.jobId));
    if (!stored || !isImageCollectionJob(stored)) throw new Error('Задание очереди изображений не найдено');
    if (new Date(stored.nextRunAt).getTime() > Date.now()) {
      await queued.moveToDelayed(new Date(stored.nextRunAt).getTime(),token);
      throw new DelayedError();
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([shutdown.signal,controller.signal]);
    let checking: Promise<void> | undefined;
    const poll = setInterval(() => {
      if (checking) return;
      checking = readJob(stored.id).then(current => { if (current?.cancelRequested) controller.abort(new Error('Задание остановлено оператором')); })
        .catch(error => controller.abort(error)).finally(() => { checking = undefined; });
    },3000);
    poll.unref();
    try {
      const result = await collectImageJob(stored,signal);
      const current = await readJob(stored.id);
      if (current?.status === 'queued' && new Date(current.nextRunAt).getTime() > Date.now()) {
        await queued.moveToDelayed(new Date(current.nextRunAt).getTime(),token);
        throw new DelayedError();
      }
      return result;
    } catch (error) {
      if (!(error instanceof DelayedError)) {
        const current = await readJob(stored.id);
        if (current?.status === 'completed') return current.result;
        const interrupted = signal.aborted || imageDependencyUnavailable(error);
        await setJobState(stored.id,{ status: current?.cancelRequested || current?.status === 'cancelled' ? 'cancelled' : interrupted || queued.attemptsMade+1 < (queued.opts.attempts || 1) ? 'queued' : 'failed',
          error: error instanceof Error ? error.message : 'Ошибка обработки изображения',
          ...(interrupted ? { nextRunAt: new Date(Date.now()+15_000).toISOString() } : {}) });
      }
      throw error;
    } finally { clearInterval(poll); await checking; }
  },{ connection, autorun: false, concurrency: 4, lockDuration: 180_000 });
  worker.on('error',error => console.error('Ошибка очереди изображений:',error.message));
  worker.on('failed',(job,error) => console.error(`Ошибка задания изображения ${job?.id ?? ''}: ${error.message}`));
  worker.once('closing',() => {
    shutdown.abort(new Error('Image worker stopping'));
    if (connection.status !== 'ready') connection.disconnect();
  });
  connection.on('close',() => { if (shutdown.signal.aborted) connection.disconnect(); });
  worker.once('closed',() => connection.disconnect());
  return worker;
}
