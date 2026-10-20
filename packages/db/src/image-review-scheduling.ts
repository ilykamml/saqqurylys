import { createHash } from 'node:crypto';
import { IMAGE_REVIEW_MODEL, IMAGE_REVIEW_POLICY_VERSION } from '../../../apps/analysis/src/image-review-contracts.js';
import { getActiveDatasetSql } from '../../config/src/index.js';
import type { DurableJob } from '../../domain/src/index.js';
import { getPool } from './client.js';
import { currentOwnProjectWebsiteCaptureSql } from './web-presence.js';
import { readImageJobOrigins } from './image-repository.js';
import type { ImageAsset, ImageOrigin } from './image-repository.js';
import { createJobInState } from './queue.js';
import { mutateState } from './state.js';

interface SavedGalleryRow {
  origin_id: string; origin_job_id: string; project_id: string; asset_id: string; source_id: string; source_version_id: string; city_id: string;
  sequence: string; sha256: string; storage_key: string; media_type: ImageAsset['mediaType']; byte_length: number;
  width: number; height: number; fingerprint: ImageAsset['fingerprint'];
}

// A policy update is not a new source observation or a new publication grant.
// Only an already stored photo on the currently selected, confirmed native card can be revisited.
const savedNativeGallerySql = `SELECT origin.id AS origin_id,origin.job_id AS origin_job_id,origin.project_id,origin.asset_id,
    origin.source_id,origin.source_version_id,project.city_id,asset.sequence::text,asset.sha256,asset.storage_key,
    asset.media_type,asset.byte_length,asset.width,asset.height,asset.fingerprint
  FROM image_origins origin JOIN image_assets asset ON asset.id=origin.asset_id
  JOIN jobs original_job ON original_job.id=origin.job_id
  JOIN source_versions capture ON capture.id=origin.source_version_id AND capture.source_id=origin.source_id
  JOIN material_versions version ON version.source_version_id=capture.id
  JOIN materials material ON material.current_version_id=version.id AND material.source_id=origin.source_id
  JOIN material_links link ON link.material_id=material.id AND link.subject_type='project' AND link.subject_id=origin.project_id AND link.confirmed
  JOIN projects project ON project.id=origin.project_id
  JOIN sources source ON source.id=origin.source_id
  JOIN regions city ON city.id=project.city_id AND city.public_enabled
  JOIN regions region ON region.id=project.region_id AND region.public_enabled
  WHERE origin.native_project_gallery AND origin.placement='project_gallery' AND origin.identity_status='matched'
    AND origin.ai_use_permitted AND origin.public_display_permitted
    AND (origin.observed_sha256=asset.sha256 OR EXISTS(
      SELECT 1 FROM image_asset_hashes observed WHERE observed.asset_id=asset.id
        AND observed.sha256=origin.observed_sha256 AND observed.storage_key IS NOT NULL))
    AND original_job.dataset=${getActiveDatasetSql()} AND original_job.kind='fetch' AND original_job.status='completed' AND NOT original_job.cancel_requested
    AND original_job.subject_type='project' AND original_job.subject_id=origin.project_id AND original_job.source_id=origin.source_id
    AND original_job.payload#>>'{payload,operation}'='image' AND origin.source_version_id=ANY(original_job.input_version_ids)
    AND project.dataset=${getActiveDatasetSql()} AND project.redirected_to IS NULL AND project.payload->>'identityStatus'='confirmed'
    AND COALESCE(project.payload->>'synthetic','false') <> 'true' AND material.dataset=${getActiveDatasetSql()}
    AND COALESCE(material.payload->>'synthetic','false') <> 'true' AND capture.status='available' AND source.enabled
    AND (source.adapter_id IN ('homeportal-search','homeportal-detail','krisha-projects')
      OR (${currentOwnProjectWebsiteCaptureSql('project')}))
    AND COALESCE(source.payload#>>'{config,publicImages}','true') <> 'false'
    AND COALESCE(source.payload#>>'{config,aiUse}','true') <> 'false'
    AND COALESCE(capture.payload#>>'{metadata,publicImagesPermitted}','true') <> 'false'
    AND COALESCE(capture.payload#>>'{metadata,aiUsePermitted}','true') <> 'false'
    AND COALESCE(version.payload#>>'{metadata,publicImagesPermitted}','true') <> 'false'
    AND COALESCE(version.payload#>>'{metadata,aiUsePermitted}','true') <> 'false'`;

/** Bounded bootstrap/tick work only; the ordinary image worker owns all visual review and leases. */
export async function enqueueSavedNativeGalleryPolicyReviews(): Promise<number> {
  const rows = await getPool().query<SavedGalleryRow & { review_key: string; refresh_provenance: boolean }>(`WITH eligible AS (${savedNativeGallerySql}),
    candidates AS (
      SELECT photo.*,review.asset_id IS NOT NULL AS refresh_provenance,
        'image-policy-review-' || $1 || '-' || $2 || '-' || photo.project_id || '-' || photo.asset_id ||
          CASE WHEN review.asset_id IS NOT NULL THEN '-native-provenance' ELSE '' END AS review_key
      FROM eligible photo
      LEFT JOIN image_reviews review ON review.project_id=photo.project_id AND review.asset_id=photo.asset_id
        AND review.model=$1 AND review.policy_version=$2
      LEFT JOIN image_origins reviewed_origin ON reviewed_origin.id=review.origin_id
      WHERE review.asset_id IS NULL OR (review.status='completed' AND review.relevance<>'project'
        AND NOT COALESCE(reviewed_origin.project_id=photo.project_id AND reviewed_origin.native_project_gallery
          AND reviewed_origin.placement='project_gallery' AND reviewed_origin.identity_status='matched',false))
    )
    SELECT DISTINCT ON (photo.project_id,photo.asset_id) photo.*
    FROM candidates photo
    WHERE NOT EXISTS(SELECT 1 FROM jobs job WHERE job.idempotency_key=photo.review_key)
    ORDER BY photo.project_id,photo.asset_id,photo.origin_id LIMIT 25`, [IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION]);
  if (!rows.rows.length) return 0;
  return mutateState(state => {
    const before = state.jobs.length;
    for (const photo of rows.rows) createJobInState(state,{ kind: 'fetch',key: photo.review_key,
      subject: { type: 'project',id: photo.project_id },sourceId: photo.source_id,regionId: photo.city_id,inputVersionIds: [photo.source_version_id],
      payload: { operation: 'image',purpose: 'image_policy_review',projectId: photo.project_id,sourceVersionId: photo.source_version_id,
        assetId: photo.asset_id,originId: photo.origin_id,reviewModel: IMAGE_REVIEW_MODEL,reviewPolicyVersion: IMAGE_REVIEW_POLICY_VERSION,
        ...(photo.refresh_provenance ? { refreshProvenance: true } : {}) } });
    return state.jobs.length-before;
  },{ scope: { jobIds: rows.rows.map(photo => `job-${createHash('sha256').update(photo.review_key).digest('hex').slice(0,40)}`) } });
}

/** A shared canonical asset alone is not identity: require its current confirmed native capture and observed bytes. */
export async function readCurrentNativeGalleryOrigin(projectId: string, assetId: string): Promise<ImageOrigin | null> {
  const row = (await getPool().query<SavedGalleryRow>(`${savedNativeGallerySql}
    AND origin.project_id=$1 AND origin.asset_id=$2 ORDER BY origin.id LIMIT 1`, [projectId,assetId])).rows[0];
  if (!row) return null;
  return (await readImageJobOrigins(row.origin_job_id)).find(origin => origin.id === row.origin_id) ?? null;
}

/** Revalidate the original current-card permission at execution; a job payload alone cannot supply provenance. */
export async function readSavedNativeGalleryPolicyReview(job: DurableJob): Promise<{ asset: ImageAsset; origins: ImageOrigin[] } | null> {
  if (job.kind !== 'fetch' || job.payload.operation !== 'image' || job.payload.purpose !== 'image_policy_review'
    || job.subject?.type !== 'project' || job.payload.projectId !== job.subject.id || !job.sourceId
    || typeof job.payload.originId !== 'string' || typeof job.payload.assetId !== 'string' || typeof job.payload.sourceVersionId !== 'string'
    || !job.inputVersionIds.includes(job.payload.sourceVersionId)
    || job.payload.reviewModel !== IMAGE_REVIEW_MODEL || job.payload.reviewPolicyVersion !== IMAGE_REVIEW_POLICY_VERSION) return null;
  const row = (await getPool().query<SavedGalleryRow>(`${savedNativeGallerySql}
    AND origin.id=$1 AND origin.asset_id=$2 AND origin.project_id=$3 AND origin.source_id=$4 AND origin.source_version_id=$5 LIMIT 1`,
    [job.payload.originId,job.payload.assetId,job.subject.id,job.sourceId,job.payload.sourceVersionId])).rows[0];
  if (!row) return null;
  const origins = (await readImageJobOrigins(row.origin_job_id)).filter(origin => origin.id === row.origin_id);
  if (!origins.length) return null;
  return { asset: { id: row.asset_id,sequence: row.sequence,sha256: row.sha256,storageKey: row.storage_key,mediaType: row.media_type,
    byteLength: row.byte_length,width: row.width,height: row.height,fingerprint: row.fingerprint },origins };
}
