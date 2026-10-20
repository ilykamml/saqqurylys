import { getActiveDatasetSql } from '../../config/src/index.js';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { IMAGE_REVIEW_MODEL, IMAGE_REVIEW_POLICY_VERSION, PROJECT_GALLERY_IMAGE_CATEGORIES, type ImageReviewResult, type ImageReviewVerdict } from '../../../apps/analysis/src/image-review-contracts.js';
import { AD_PREVIEW_POLICY_VERSION, adPreviewResultSchema, isSafeAdPreview, type AdPreviewResult } from '../../../apps/analysis/src/ad-preview-contracts.js';
import { nativeAdvertisementImageCapture } from '../../connectors/src/advertisement-image-publication.js';
import type { SourceImageCandidate } from '../../connectors/src/types.js';
import { validatePublicUrl } from '../../connectors/src/http.js';
import type { Actor, DurableJob, Material, MaterialVersion, Project, Source } from '../../domain/src/index.js';
import { computeImageFingerprint, findVisualMatches, verifyVisualDuplicate, type ImageFingerprint } from '../../images/src/index.js';
import { getPool, transaction } from './client.js';
import { storage } from './storage.js';
import { FACEBOOK_PHOTO_TYPE, readFacebookPhoto } from '../../connectors/src/facebook-gallery.js';
import { currentOwnProjectWebsiteCaptureSql } from './web-presence.js';

export interface ImageAsset {
  id: string;
  sequence: string;
  sha256: string;
  storageKey: string;
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
  byteLength: number;
  width: number;
  height: number;
  fingerprint: ImageFingerprint;
}
interface AssetRow {
  id: string; sequence: string; sha256: string; storage_key: string; media_type: ImageAsset['mediaType'];
  byte_length: number; width: number; height: number; fingerprint: ImageFingerprint;
}
const assetColumns = 'id,sequence::text,sha256,storage_key,media_type,byte_length,width,height,fingerprint';
const fingerprintPageSize = 32;
const reviewLeaseMs = 5 * 60_000;
type Queryable = pg.Pool | pg.PoolClient;
function asset(row: AssetRow): ImageAsset {
  return { id: row.id, sequence: row.sequence, sha256: row.sha256, storageKey: row.storage_key, mediaType: row.media_type,
    byteLength: row.byte_length, width: row.width, height: row.height, fingerprint: row.fingerprint };
}

export async function readImageCollectionContext(projectId: string, sourceId: string, sourceVersionId: string): Promise<{ project: Project; source: Source; metadata: Record<string, unknown> } | null> {
  const result = await getPool().query<{ project: Project; source: Source; metadata: Record<string, unknown> }>(
    `WITH RECURSIVE project_path AS (
       SELECT id,redirected_to,payload,ARRAY[id] AS visited FROM projects
       WHERE id=$1 AND dataset=${getActiveDatasetSql()} AND COALESCE(payload->>'synthetic','false') <> 'true'
       UNION ALL
       SELECT p.id,p.redirected_to,p.payload,path.visited || p.id FROM projects p
       JOIN project_path path ON p.id=path.redirected_to
       WHERE p.dataset=${getActiveDatasetSql()} AND COALESCE(p.payload->>'synthetic','false') <> 'true' AND NOT p.id=ANY(path.visited)
     )
     SELECT p.payload AS project,s.payload AS source,v.payload->'metadata' AS metadata
     FROM project_path p JOIN source_versions v ON v.id=$3 JOIN sources s ON s.id=v.source_id
     JOIN source_records record ON record.id=v.source_record_id AND record.dataset=${getActiveDatasetSql()}
     JOIN materials material ON material.id=record.material_id AND material.dataset=record.dataset
     WHERE COALESCE(material.payload->>'synthetic','false')<>'true'
       AND COALESCE(v.payload#>>'{metadata,synthetic}','false')<>'true'
       AND p.redirected_to IS NULL AND s.id=$2 AND (p.id=$1 OR EXISTS (
       SELECT 1 FROM material_versions mv JOIN material_links link ON link.material_id=mv.material_id
       WHERE mv.source_version_id=v.id AND link.subject_type='project' AND link.subject_id=p.id AND link.confirmed
     ))`, [projectId, sourceId, sourceVersionId]);
  return result.rows[0] ?? null;
}

export interface ImageOrigin {
  id: string;
  projectId: string;
  sourceId: string;
  sourceVersionId: string;
  sourceUrl: string;
  imageUrl: string;
  placement: SourceImageCandidate['placement'];
  caption?: string;
  alt?: string;
  identityStatus: 'matched' | 'ambiguous';
  nativeProjectGallery: boolean;
  aiUsePermitted: boolean;
  publicDisplayPermitted: boolean;
  assetId: string | null;
}

/** Jobs and all of their distinct page locators are committed together, without loading accumulated state. */
export async function persistImageCandidateJob(input: {
  job: DurableJob; projectId: string; sourceVersionId: string; sourceUrl: string; candidates: SourceImageCandidate[];
  identityStatus: ImageOrigin['identityStatus']; nativeProjectGallery: boolean; aiUsePermitted: boolean; publicDisplayPermitted: boolean; observedAt: string;
}): Promise<boolean> {
  return transaction(async client => {
    const j = input.job;
    if(typeof j.payload.researchRequestId==='string'){
      const root=await client.query<{cancel_requested:boolean;status:string;payload:DurableJob}>(`SELECT cancel_requested,status,payload FROM jobs
        WHERE dataset=${getActiveDatasetSql()} AND id=$1 FOR UPDATE`,[j.payload.researchRequestId]);
      if(!root.rows[0]||root.rows[0].cancel_requested||root.rows[0].status==='cancelled')return false;
      if(j.payload.nativeFacebookPhoto===true&&root.rows[0].payload.payload.projectId!==input.projectId)return false;
    }
    if(j.payload.nativeFacebookPhoto===true){
      const project=await client.query<{payload:Project}>(`SELECT payload FROM projects WHERE id=$1 AND dataset=${getActiveDatasetSql()} FOR UPDATE`,[input.projectId]);
      if(!project.rows[0]||project.rows[0].payload.archivedAt||project.rows[0].payload.redirectedTo)return false;
    }
    // A later ambiguous pass can revoke this exact observation's publication grant.
    // Reconfirmation must fetch anonymously again, not reuse a terminal job's cached bytes.
    const inserted = await client.query<{ reopened: boolean }>(`INSERT INTO jobs(id,dataset,kind,status,idempotency_key,subject_type,subject_id,source_id,region_id,input_version_ids,
      attempts,max_attempts,progress,stage,error,created_at,started_at,finished_at,next_run_at,cancel_requested,dependencies,cost_usd,payload)
      VALUES($1,${getActiveDatasetSql()},$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
      ON CONFLICT(idempotency_key) DO UPDATE SET status='queued',attempts=0,progress=0,stage=NULL,error=NULL,
        started_at=NULL,finished_at=NULL,next_run_at=EXCLUDED.next_run_at,cost_usd=NULL,
        payload=jobs.payload || jsonb_build_object('status','queued','attempts',0,'progress',0,'stage',NULL,'error',NULL,
          'startedAt',NULL,'finishedAt',NULL,'nextRunAt',EXCLUDED.payload->'nextRunAt','costUsd',NULL,'result',NULL)
      WHERE $23 AND jobs.status='completed' AND NOT jobs.cancel_requested
        AND EXISTS(SELECT 1 FROM image_origins origin WHERE origin.job_id=jobs.id AND NOT origin.public_display_permitted)
      RETURNING (xmax<>0) AS reopened`,
    [j.id,j.kind,j.status,j.idempotencyKey,j.subject?.type,j.subject?.id,j.sourceId,j.regionId,j.inputVersionIds,j.attempts,j.maxAttempts,j.progress,
      j.stage,j.error,j.createdAt,j.startedAt,j.finishedAt,j.nextRunAt,j.cancelRequested,j.dependencies,j.costUsd,JSON.stringify(j),input.publicDisplayPermitted]);
    if (inserted.rows[0]?.reopened) {
      await client.query(`UPDATE image_origins SET public_display_permitted=true,observed_sha256=NULL,status='queued',error=NULL,updated_at=now()
        WHERE job_id=$1`, [j.id]);
    }
    const previous = (await client.query<{ asset_id: string | null; observed_sha256: string | null; public_display_permitted: boolean; status: string }>(
      'SELECT asset_id,observed_sha256,public_display_permitted,status FROM image_origins WHERE job_id=$1 ORDER BY id LIMIT 1', [j.id])).rows[0];
    if (!input.publicDisplayPermitted) {
      await client.query(`UPDATE image_origins SET public_display_permitted=false
        WHERE project_id=$1 AND source_id=$2 AND source_version_id=$3 AND image_url=ANY($4::text[])`,
      [input.projectId,j.sourceId,input.sourceVersionId,input.candidates.map(candidate => candidate.url)]);
    }
    for (const candidate of input.candidates) {
      const id = `image-origin-${createHash('sha256').update(JSON.stringify([j.id,candidate.url,candidate.provenance])).digest('hex')}`;
      await client.query(`INSERT INTO image_origins(id,job_id,project_id,source_id,source_version_id,asset_id,source_url,image_url,provenance,placement,
        caption,alt,author,declared_width,declared_height,identity_status,native_project_gallery,ai_use_permitted,public_display_permitted,observed_sha256,status,observed_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) ON CONFLICT(id) DO NOTHING`,
      [id,j.id,input.projectId,j.sourceId,input.sourceVersionId,previous?.asset_id ?? null,candidate.provenance.sourceUrl || input.sourceUrl,candidate.url,
        JSON.stringify(candidate.provenance),candidate.placement,candidate.caption ?? null,candidate.alt ?? null,candidate.author ?? null,candidate.width ?? null,
        candidate.height ?? null,input.identityStatus,input.nativeProjectGallery && candidate.placement === 'project_gallery',input.aiUsePermitted,
        input.publicDisplayPermitted,previous?.public_display_permitted || !input.publicDisplayPermitted ? previous?.observed_sha256 ?? null : null,previous?.status ?? 'queued',input.observedAt]);
    }
    return inserted.rowCount === 1;
  });
}

export async function readImageJobOrigins(jobId: string): Promise<ImageOrigin[]> {
  const result = await getPool().query<{
    id: string; project_id: string; source_id: string; source_version_id: string; source_url: string; image_url: string;
    placement: ImageOrigin['placement']; caption: string | null; alt: string | null; identity_status: ImageOrigin['identityStatus'];
    native_project_gallery: boolean; ai_use_permitted: boolean; public_display_permitted: boolean; asset_id: string | null;
  }>(`SELECT id,project_id,source_id,source_version_id,source_url,image_url,placement,caption,alt,identity_status,native_project_gallery,ai_use_permitted,public_display_permitted,asset_id
      FROM image_origins WHERE job_id=$1 ORDER BY native_project_gallery DESC,identity_status DESC,id`, [jobId]);
  return result.rows.map(row => ({ id: row.id, projectId: row.project_id, sourceId: row.source_id, sourceVersionId: row.source_version_id,
    sourceUrl: row.source_url, imageUrl: row.image_url, placement: row.placement, ...(row.caption ? { caption: row.caption } : {}),
    ...(row.alt ? { alt: row.alt } : {}), identityStatus: row.identity_status, nativeProjectGallery: row.native_project_gallery,
    aiUsePermitted: row.ai_use_permitted,publicDisplayPermitted: row.public_display_permitted,assetId: row.asset_id }));
}

/** Prioritize confirmed native galleries before news that need their reference photographs, not before interactive work. */
export async function readPriorityNativeGalleryJobs(): Promise<Set<string>> {
  const result = await getPool().query<{ job_id: string }>(`SELECT DISTINCT job.id AS job_id,job.next_run_at
    FROM image_origins origin JOIN jobs job ON job.id=origin.job_id OR (
      job.payload#>>'{payload,purpose}'='image_policy_review' AND origin.id=job.payload#>>'{payload,originId}'
      AND origin.asset_id=job.payload#>>'{payload,assetId}' AND job.payload#>>'{payload,projectId}'=origin.project_id
      AND job.payload#>>'{payload,sourceVersionId}'=origin.source_version_id
      AND job.payload#>>'{payload,reviewModel}'=$1 AND job.payload#>>'{payload,reviewPolicyVersion}'=$2)
    JOIN source_versions capture ON capture.id=origin.source_version_id AND capture.source_id=origin.source_id
    JOIN material_versions version ON version.source_version_id=capture.id
    JOIN materials material ON material.current_version_id=version.id
    JOIN material_links link ON link.material_id=material.id AND link.subject_type='project' AND link.confirmed
    JOIN projects project ON project.id=origin.project_id AND project.id=link.subject_id
    JOIN sources source ON source.id=origin.source_id
    JOIN regions city ON city.id=project.city_id AND city.public_enabled
    JOIN regions region ON region.id=project.region_id AND region.public_enabled
    WHERE origin.native_project_gallery AND origin.placement='project_gallery'
      AND origin.identity_status='matched' AND origin.public_display_permitted AND origin.ai_use_permitted
      AND job.dataset=${getActiveDatasetSql()} AND job.kind='fetch' AND job.status IN ('queued','running') AND NOT job.cancel_requested
      AND job.subject_type='project' AND job.subject_id=origin.project_id AND job.source_id=origin.source_id
      AND origin.source_version_id=ANY(job.input_version_ids) AND job.payload#>>'{payload,operation}'='image'
      AND NOT EXISTS(SELECT 1 FROM unnest(job.dependencies) dependency_id(id) LEFT JOIN jobs dependency ON dependency.id=dependency_id.id
        WHERE dependency.status IS DISTINCT FROM 'completed')
      AND project.dataset=${getActiveDatasetSql()} AND project.redirected_to IS NULL AND project.payload->>'identityStatus'='confirmed'
      AND COALESCE(project.payload->>'synthetic','false') <> 'true' AND source.enabled
      AND source.adapter_id IN ('homeportal-search','homeportal-detail','krisha-projects')
      AND COALESCE(source.payload#>>'{config,publicImages}','true') <> 'false'
      AND COALESCE(source.payload#>>'{config,aiUse}','true') <> 'false'
      AND COALESCE(version.payload#>>'{metadata,publicImagesPermitted}','true') <> 'false'
      AND COALESCE(version.payload#>>'{metadata,aiUsePermitted}','true') <> 'false'
    ORDER BY job.next_run_at,job.id LIMIT 1000`, [IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION]);
  return new Set(result.rows.map(row => row.job_id));
}

async function exactAsset(client: Queryable, sha256: string): Promise<ImageAsset | null> {
  const result = await client.query<AssetRow>(`SELECT ${assetColumns.split(',').map(column => column === 'sequence::text' ? 'a.sequence::text' : `a.${column}`).join(',')}
    FROM image_asset_hashes h JOIN image_assets a ON a.id=h.asset_id WHERE h.sha256=$1`, [sha256]);
  return result.rows[0] ? asset(result.rows[0]) : null;
}

export interface CanonicalImageResult {
  asset: ImageAsset;
  duplicate: boolean;
  method: string;
  score: number;
}

/** Scan and geometric verification are outside the lock. Under the lock, a changed tail causes another optimistic scan. */
export async function saveCanonicalImage(input: {
  bytes: Uint8Array; mediaType: ImageAsset['mediaType']; originIds: string[]; anonymous: boolean; deduplication?: 'exact-sha256';
}, signal?: AbortSignal): Promise<CanonicalImageResult> {
  if (!input.originIds.length) throw new Error('Изображение должно иметь сохранённое происхождение');
  const hash = createHash('sha256').update(input.bytes).digest('hex');
  let canonical = await exactAsset(getPool(), hash);
  const fingerprint = canonical?.sha256 === hash ? canonical.fingerprint : await computeImageFingerprint(input.bytes,signal);
  if (hash !== fingerprint.sha256) throw new Error('Отпечаток не соответствует исходному изображению');
  let method = 'sha256';
  let score = 1;
  const visualDeduplication = input.deduplication !== 'exact-sha256';
  let scannedThrough = '0';
  for (;;) {
    signal?.throwIfAborted();
    if (!canonical && visualDeduplication) {
      const through = (await getPool().query<{ sequence: string }>("SELECT COALESCE(max(sequence),0)::text AS sequence FROM image_assets")).rows[0]!.sequence;
      let cursor = scannedThrough;
      while (BigInt(cursor) < BigInt(through)) {
        signal?.throwIfAborted();
        const page = await getPool().query<AssetRow>(`SELECT ${assetColumns} FROM image_assets
          WHERE sequence>$1::bigint AND sequence<=$2::bigint ORDER BY sequence LIMIT $3`, [cursor,through,fingerprintPageSize]);
        if (!page.rows.length) break;
        const matches = await findVisualMatches(fingerprint, page.rows.map(row => ({ id: row.id, fingerprint: row.fingerprint })), signal);
        for (const match of matches) {
          const row = page.rows.find(item => item.id === match.id);
          if (!row) throw new Error('Сравнение вернуло неизвестное изображение');
          const original = await storage.get(row.storage_key);
          const verified = await verifyVisualDuplicate(input.bytes, original, match, signal);
          if (verified.duplicate) { canonical = asset(row); method = verified.method; score = verified.score; break; }
        }
        cursor = page.rows.at(-1)!.sequence;
        if (canonical) break;
      }
      scannedThrough = through;
    }
    let preserveObservedVariant = false;
    const decision = await transaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('saq-canonical-image-assets'))");
      signal?.throwIfAborted();
      const exact = await exactAsset(client, hash);
      if (exact) { canonical = exact; method = 'sha256'; score = 1; }
      else if (canonical) {
        const current = await client.query<AssetRow>(`SELECT ${assetColumns} FROM image_assets WHERE id=$1`,[canonical.id]);
        canonical = asset(current.rows[0]!);
      }
      if (!canonical && visualDeduplication) {
        const currentSequence = (await client.query<{ sequence: string }>("SELECT COALESCE(max(sequence),0)::text AS sequence FROM image_assets")).rows[0]!.sequence;
        if (BigInt(currentSequence) > BigInt(scannedThrough)) return null;
      }
      const duplicate = canonical !== null;
      if (!canonical) {
        const stored = await storage.put(input.bytes, 'private');
        if (stored.hash !== hash) throw new Error('Хранилище вернуло другой SHA-256');
        const saved = await client.query<AssetRow>(`INSERT INTO image_assets(id,sha256,storage_key,media_type,byte_length,width,height,fingerprint)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${assetColumns}`,
        [`image-${hash}`,hash,stored.key,input.mediaType,stored.byteLength,fingerprint.width,fingerprint.height,JSON.stringify(fingerprint)]);
        canonical = asset(saved.rows[0]!);
        method = 'original'; score = 1;
      }
      await client.query(`INSERT INTO image_asset_hashes(sha256,asset_id,match_method,match_score) VALUES($1,$2,$3,$4) ON CONFLICT(sha256) DO NOTHING`,
        [hash,canonical.id,method,score]);
      // A geometrically verified higher-resolution observation replaces the representative,
      // not its identity. Keep the previous bytes addressable by every historical origin.
      if (canonical.sha256 !== hash && fingerprint.width >= canonical.width && fingerprint.height >= canonical.height
        && fingerprint.width * fingerprint.height > canonical.width * canonical.height) {
        await client.query(`UPDATE image_asset_hashes SET storage_key=$3,media_type=$4,byte_length=$5,width=$6,height=$7
          WHERE sha256=$1 AND asset_id=$2`,
          [canonical.sha256,canonical.id,canonical.storageKey,canonical.mediaType,canonical.byteLength,canonical.width,canonical.height]);
        const stored = await storage.put(input.bytes,'private');
        const promoted = await client.query<AssetRow>(`UPDATE image_assets
          SET sha256=$2,storage_key=$3,media_type=$4,byte_length=$5,width=$6,height=$7,fingerprint=$8
          WHERE id=$1 RETURNING ${assetColumns}`,
          [canonical.id,hash,stored.key,input.mediaType,stored.byteLength,fingerprint.width,fingerprint.height,JSON.stringify(fingerprint)]);
        canonical = asset(promoted.rows[0]!);
      }
      const observed = await client.query<{ public_display_permitted: boolean }>(`UPDATE image_origins
        SET asset_id=$2,observed_sha256=$3,public_display_permitted=public_display_permitted AND $4,
        status='stored',error=NULL,updated_at=now() WHERE id=ANY($1::text[]) RETURNING public_display_permitted`,
        [input.originIds,canonical.id,hash,input.anonymous]);
      preserveObservedVariant = observed.rows.length > 0;
      return { asset: canonical, duplicate, method, score };
    });
    if (decision) {
      if (preserveObservedVariant && decision.asset.sha256 !== hash) {
        const retained = await getPool().query<{ storage_key: string | null }>(
          'SELECT storage_key FROM image_asset_hashes WHERE sha256=$1 AND asset_id=$2', [hash,decision.asset.id]);
        if (!retained.rows[0]?.storage_key) {
          const observedFingerprint = fingerprint.sha256 === hash ? fingerprint : await computeImageFingerprint(input.bytes,signal);
          if (observedFingerprint.sha256 !== hash) throw new Error('Отпечаток публичного варианта не соответствует полученным байтам');
          const stored = await storage.put(input.bytes,'private');
          if (stored.hash !== hash) throw new Error('Хранилище вернуло другой SHA-256 публичного варианта');
          await getPool().query(`UPDATE image_asset_hashes SET storage_key=$3,media_type=$4,byte_length=$5,width=$6,height=$7
            WHERE sha256=$1 AND asset_id=$2`,
            [hash,decision.asset.id,stored.key,input.mediaType,stored.byteLength,observedFingerprint.width,observedFingerprint.height]);
        }
      }
      return decision;
    }
  }
}

/** Store one immutable display derivative without changing source-byte hash lineage. */
export async function saveImageDisplayDerivative(input: {
  assetId: string; observedSha256: string; bytes: Uint8Array; width: number; height: number;
}): Promise<void> {
  if (!/^[a-f0-9]{64}$/u.test(input.observedSha256) || input.bytes.byteLength < 1 || input.bytes.byteLength > 2 * 1024 * 1024
    || !Number.isSafeInteger(input.width) || input.width <= 0 || !Number.isSafeInteger(input.height) || input.height <= 0) {
    throw new Error('Некорректный производный файл изображения');
  }
  const stored = await storage.put(input.bytes, 'private');
  const result = await getPool().query<{ sha256: string; storage_key: string; byte_length: number; width: number; height: number }>(
    `INSERT INTO image_display_derivatives(asset_id,observed_sha256,sha256,storage_key,media_type,byte_length,width,height)
     VALUES($1,$2,$3,$4,'image/jpeg',$5,$6,$7) ON CONFLICT(asset_id,observed_sha256) DO NOTHING
     RETURNING sha256,storage_key,byte_length,width,height`,
    [input.assetId,input.observedSha256,stored.hash,stored.key,stored.byteLength,input.width,input.height]);
  if (result.rowCount === 1) return;
  const existing = (await getPool().query<{ sha256: string; storage_key: string; byte_length: number; width: number; height: number }>(
    `SELECT sha256,storage_key,byte_length,width,height FROM image_display_derivatives WHERE asset_id=$1 AND observed_sha256=$2`,
    [input.assetId,input.observedSha256])).rows[0];
  if (!existing || existing.sha256 !== stored.hash || existing.storage_key !== stored.key || existing.byte_length !== stored.byteLength
    || existing.width !== input.width || existing.height !== input.height) throw new Error('Изменился уже сохранённый неизменяемый производный файл');
}
export async function readImageDisplayDerivative(assetId: string, observedSha256: string): Promise<{
  bytes: Uint8Array; mediaType: 'image/jpeg'; width: number; height: number;
} | null> {
  const row = (await getPool().query<{ sha256: string; storage_key: string; byte_length: number; width: number; height: number }>(
    `SELECT sha256,storage_key,byte_length,width,height FROM image_display_derivatives WHERE asset_id=$1 AND observed_sha256=$2`,
    [assetId,observedSha256])).rows[0];
  if (!row) return null;
  const bytes = await storage.get(row.storage_key);
  if (bytes.byteLength !== row.byte_length || createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
    throw new Error('Сохранённый производный файл изображения не соответствует контрольной сумме и размеру');
  }
  return { bytes,mediaType: 'image/jpeg',width: row.width,height: row.height };
}


export async function setImageOriginStatus(jobId: string, status: 'reviewed' | 'failed' | 'blocked', error: string | null = null): Promise<void> {
  await getPool().query('UPDATE image_origins SET status=$2,error=$3,updated_at=now() WHERE job_id=$1', [jobId,status,error]);
}

export type ImageReviewClaim = { status: 'cached'; result: ImageReviewResult }
  | { status: 'busy'; retryAt: string } | { status: 'claimed'; token: string };
export async function claimImageReview(projectId: string, assetId: string, originId: string, contextHash: string,
  options?: { reopenChangedContext?: boolean }): Promise<ImageReviewClaim> {
  if (!/^[a-f0-9]{64}$/.test(contextHash)) throw new Error('Некорректное проверочное значение контекста изображения');
  return transaction(async client => {
    const token = randomUUID();
    const claim = await client.query(`INSERT INTO image_reviews(project_id,asset_id,model,policy_version,status,origin_id,claim_token,lease_until,context_hash)
      VALUES($1,$2,$3,$4,'reviewing',$5,$6,now()+($7::integer * interval '1 millisecond'),$8)
      ON CONFLICT(project_id,asset_id,model,policy_version) DO UPDATE SET status='reviewing',origin_id=EXCLUDED.origin_id,
        claim_token=EXCLUDED.claim_token,lease_until=EXCLUDED.lease_until,context_hash=EXCLUDED.context_hash,error=NULL,updated_at=now()
      WHERE image_reviews.status='failed' OR (image_reviews.status='reviewing' AND image_reviews.lease_until<=now())
        OR ($9 AND image_reviews.status='completed' AND image_reviews.relevance<>'project' AND image_reviews.context_hash IS DISTINCT FROM EXCLUDED.context_hash
          AND NOT EXISTS(SELECT 1 FROM image_origins previous WHERE previous.id=image_reviews.origin_id
            AND previous.project_id=$1 AND previous.native_project_gallery AND previous.placement='project_gallery' AND previous.identity_status='matched'
            AND NOT EXISTS(SELECT 1 FROM image_origins incoming WHERE incoming.id=EXCLUDED.origin_id
              AND incoming.project_id=$1 AND incoming.native_project_gallery AND incoming.placement='project_gallery' AND incoming.identity_status='matched')))
      RETURNING claim_token`,
    [projectId,assetId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION,originId,token,reviewLeaseMs,contextHash,options?.reopenChangedContext !== false]);
    if (claim.rowCount) return { status: 'claimed', token };
    const row = (await client.query<{ status: string; result: ImageReviewResult | null; lease_until: Date }>(
      'SELECT status,result,lease_until FROM image_reviews WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4',
      [projectId,assetId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION])).rows[0]!;
    return row.status === 'completed' && row.result ? { status: 'cached', result: row.result }
      : { status: 'busy', retryAt: row.lease_until.toISOString() };
  });
}
export async function completeImageReview(projectId: string, assetId: string, token: string, result: ImageReviewResult): Promise<void> {
  if (result.model !== IMAGE_REVIEW_MODEL || result.policyVersion !== IMAGE_REVIEW_POLICY_VERSION) throw new Error('Модель или политика оценки изображения изменилась');
  const verdict = result.verdict;
  const saved = await getPool().query(`UPDATE image_reviews SET status='completed',relevance=$6,category=$7,beauty_score=$8,confidence=$9,result=$10,
    error=NULL,claim_token=NULL,lease_until=NULL,updated_at=now() WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4 AND claim_token=$5`,
  [projectId,assetId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION,token,verdict.relevance,verdict.category,verdict.beautyScore,verdict.confidence,JSON.stringify(result)]);
  if (saved.rowCount !== 1) throw new Error('Потеряна аренда оценки изображения');
}
export async function failImageReview(projectId: string, assetId: string, token: string, error: string): Promise<void> {
  await getPool().query(`UPDATE image_reviews SET status='failed',error=$6,claim_token=NULL,lease_until=NULL,updated_at=now()
    WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4 AND claim_token=$5`,
  [projectId,assetId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION,token,error]);
}
// Redirected IDs remain historical locators. Only a confirmed material link can carry their photos to the canonical project.
const projectImageScopeSql = `WITH RECURSIVE project_aliases(id) AS (
  SELECT id FROM projects WHERE id=$1 AND redirected_to IS NULL AND dataset=${getActiveDatasetSql()}
    AND COALESCE(payload->>'synthetic','false') <> 'true'
  UNION
  SELECT p.id FROM projects p JOIN project_aliases alias ON p.redirected_to=alias.id
    WHERE p.dataset=${getActiveDatasetSql()} AND COALESCE(p.payload->>'synthetic','false') <> 'true'
), canonical_origins AS (
  SELECT origin.* FROM image_origins origin WHERE origin.project_id IN (SELECT id FROM project_aliases)
    AND origin.placement <> 'advertisement'
    AND (origin.project_id=$1 OR EXISTS (
      SELECT 1 FROM material_versions mv JOIN material_links link ON link.material_id=mv.material_id
      WHERE mv.source_version_id=origin.source_version_id AND link.subject_type='project' AND link.subject_id=$1 AND link.confirmed
    ))
), current_reviews AS (
  SELECT DISTINCT ON (r.asset_id) r.* FROM image_reviews r
  WHERE r.project_id IN (SELECT id FROM project_aliases) AND r.model=$2 AND r.policy_version=$3 AND r.status='completed'
    AND (r.project_id=$1 OR EXISTS (SELECT 1 FROM canonical_origins origin WHERE origin.project_id=r.project_id AND origin.asset_id=r.asset_id))
  ORDER BY r.asset_id,(r.project_id=$1) DESC,(r.relevance='project') DESC,r.updated_at DESC,r.project_id
)`;

// Relevance establishes a link to the project, not whether a document/banner depicts the object.
const projectGallerySubjectSql = `r.category IN (${PROJECT_GALLERY_IMAGE_CATEGORIES.map(category => `'${category}'`).join(',')})`;


export async function readImageReferenceAssets(projectId: string, exceptAssetId: string): Promise<ImageAsset[]> {
  const result = await getPool().query<AssetRow>(`${projectImageScopeSql}
    SELECT ${assetColumns.split(',').map(column => column === 'sequence::text' ? 'a.sequence::text' : `a.${column}`).join(',')}
    FROM image_assets a JOIN current_reviews r ON r.asset_id=a.id
    WHERE a.id<>$4 AND r.relevance='project' AND ${projectGallerySubjectSql}
      AND EXISTS(SELECT 1 FROM canonical_origins o JOIN sources s ON s.id=o.source_id
        WHERE o.asset_id=a.id AND o.native_project_gallery AND o.identity_status='matched' AND o.ai_use_permitted
          AND COALESCE(s.payload->'config'->>'aiUse','true') <> 'false'
          AND (s.adapter_id NOT IN ('telegram-web','google-ads','meta-ads') OR s.payload->'config'->>'aiUse'='true'))
    ORDER BY r.beauty_score DESC,a.id LIMIT 2`, [projectId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION,exceptAssetId]);
  return result.rows.map(asset);
}

/** Public attribution never includes the CDN URL (which may expire), fragments or credentials. */
function safeAttributionUrl(value: string): string | null {
  try {
    const url = validatePublicUrl(value);
    if (/\/(?:bot\d+:|token\/|session\/)/i.test(url.pathname)) return null;
    for (const name of [...url.searchParams.keys()]) {
      if (/token|secret|password|cookie|session|auth|api.?key|signature|credential|expires|policy|^sig$|^key$/i.test(name)) url.searchParams.delete(name);
    }
    return url.toString();
  } catch { return null; }
}
const publicImageFileSql = (internal = false) => `SELECT COALESCE(display.sha256,origin.observed_sha256) AS sha256,
    COALESCE(display.storage_key,CASE WHEN origin.observed_sha256=a.sha256 THEN a.storage_key ELSE variant.storage_key END) AS storage_key,
    COALESCE(display.media_type,CASE WHEN origin.observed_sha256=a.sha256 THEN a.media_type ELSE variant.media_type END) AS media_type,
    COALESCE(display.byte_length,CASE WHEN origin.observed_sha256=a.sha256 THEN a.byte_length ELSE variant.byte_length END) AS byte_length,
    COALESCE(display.width,CASE WHEN origin.observed_sha256=a.sha256 THEN a.width ELSE variant.width END) AS width,
    COALESCE(display.height,CASE WHEN origin.observed_sha256=a.sha256 THEN a.height ELSE variant.height END) AS height
  FROM canonical_origins origin JOIN sources source ON source.id=origin.source_id
  LEFT JOIN image_asset_hashes variant ON variant.sha256=origin.observed_sha256 AND variant.asset_id=a.id
  LEFT JOIN image_display_derivatives display ON display.asset_id=a.id AND display.observed_sha256=origin.observed_sha256
  WHERE origin.asset_id=a.id
    ${internal ? '' : "AND COALESCE(r.result->'verdict'->>'displayQuality','usable')<>'low_quality'"}
    AND (display.storage_key IS NOT NULL OR origin.observed_sha256=a.sha256 OR variant.storage_key IS NOT NULL)
    ${internal ? '' : `AND GREATEST(COALESCE(display.width,CASE WHEN origin.observed_sha256=a.sha256 THEN a.width ELSE variant.width END),
      COALESCE(display.height,CASE WHEN origin.observed_sha256=a.sha256 THEN a.height ELSE variant.height END))>=640
    AND LEAST(COALESCE(display.width,CASE WHEN origin.observed_sha256=a.sha256 THEN a.width ELSE variant.width END),
      COALESCE(display.height,CASE WHEN origin.observed_sha256=a.sha256 THEN a.height ELSE variant.height END))>=320
    AND EXISTS(SELECT 1 FROM regions city WHERE city.id=p.city_id)
    AND EXISTS(SELECT 1 FROM regions region WHERE region.id=p.region_id)`}
  ORDER BY COALESCE(display.width,CASE WHEN origin.observed_sha256=a.sha256 THEN a.width ELSE variant.width END)::bigint
      *COALESCE(display.height,CASE WHEN origin.observed_sha256=a.sha256 THEN a.height ELSE variant.height END) DESC,
    (origin.observed_sha256=a.sha256) DESC,origin.id LIMIT 1`;

export interface AcceptedProjectImage {
  id: string;
  width: number;
  height: number;
  category: ImageReviewVerdict['category'] | null;
  beautyScore: number;
  confidence: number;
  reviewedAt?: string;
  reviewStatus: 'pending' | 'verified';
  publication: 'public' | 'metadata_only';
  imageUrl: string | null;
  origins: { sourceId: string; sourceName: string; sourceUrl: string | null; rights: string; observedAt: string }[];
}
export async function listAcceptedProjectImages(projectId: string, options: { page?: number; pageSize?: number; publicOnly?: boolean } = {}): Promise<{
  items: AcceptedProjectImage[]; total: number; page: number; pageSize: number;
}> {
  const requestedPage = options.page ?? 1;
  const requestedSize = options.pageSize ?? 24;
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const pageSize = Number.isFinite(requestedSize) ? Math.min(100,Math.max(1,Math.floor(requestedSize))) : 24;
  const publicOnly = options.publicOnly === true;
  const publicFilter = publicOnly ? ' AND public_file.storage_key IS NOT NULL' : '';
  const parameters = [projectId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION];
  const where = `r.relevance='project' AND ${projectGallerySubjectSql} AND p.id=$1
    AND COALESCE(r.result->'verdict'->>'displayQuality','usable')<>'low_quality'
    AND GREATEST(COALESCE(public_file.width,a.width),COALESCE(public_file.height,a.height))>=640
    AND LEAST(COALESCE(public_file.width,a.width),COALESCE(public_file.height,a.height))>=320
    AND EXISTS(SELECT 1 FROM canonical_origins origin WHERE origin.asset_id=r.asset_id)`;
  const total = (await getPool().query<{ total: number }>(`${projectImageScopeSql}
    SELECT count(*)::integer AS total FROM current_reviews r JOIN projects p ON p.id=$1
    JOIN image_assets a ON a.id=r.asset_id LEFT JOIN LATERAL (${publicImageFileSql()}) public_file ON true
    WHERE ${where}${publicFilter}`, parameters)).rows[0]!.total;
  const pendingPredicate = `origin.native_project_gallery AND origin.placement='project_gallery' AND origin.identity_status='matched'
    AND origin.ai_use_permitted AND origin.public_display_permitted AND origin.status='stored'
    AND original_job.dataset=${getActiveDatasetSql()} AND original_job.kind='fetch'
    AND EXISTS(SELECT 1 FROM jobs review_job WHERE review_job.dataset=${getActiveDatasetSql()} AND review_job.kind='fetch'
      AND review_job.status IN ('queued','running','waiting') AND NOT review_job.cancel_requested
      AND review_job.subject_type='project' AND review_job.subject_id=origin.project_id
      AND review_job.payload#>>'{payload,purpose}'='image_policy_review'
      AND review_job.payload#>>'{payload,assetId}'=origin.asset_id
      AND review_job.payload#>>'{payload,reviewPolicyVersion}'=$3
      AND origin.source_version_id=ANY(review_job.input_version_ids))
    AND (source.adapter_id IN ('homeportal-search','homeportal-detail','krisha-projects')
      OR (${currentOwnProjectWebsiteCaptureSql('p')}))
    AND COALESCE(source.payload#>>'{config,publicImages}','true')<>'false'
    AND COALESCE(source.payload#>>'{config,aiUse}','true')<>'false'
    AND COALESCE(capture.payload#>>'{metadata,publicImagesPermitted}','true')<>'false'
    AND COALESCE(capture.payload#>>'{metadata,aiUsePermitted}','true')<>'false'
    AND COALESCE(version.payload#>>'{metadata,publicImagesPermitted}','true')<>'false'
    AND COALESCE(version.payload#>>'{metadata,aiUsePermitted}','true')<>'false'
    AND NOT EXISTS(SELECT 1 FROM current_reviews reviewed WHERE reviewed.asset_id=origin.asset_id AND reviewed.project_id=origin.project_id)`;
  const pendingTotal = (await getPool().query<{ total: number }>(`${projectImageScopeSql}
    SELECT count(DISTINCT origin.asset_id)::integer AS total FROM canonical_origins origin
    JOIN image_assets a ON a.id=origin.asset_id
    JOIN image_display_derivatives display ON display.asset_id=a.id AND display.observed_sha256=origin.observed_sha256
    JOIN jobs original_job ON original_job.id=origin.job_id AND original_job.status='completed' AND NOT original_job.cancel_requested
    JOIN source_versions capture ON capture.id=origin.source_version_id AND capture.source_id=origin.source_id AND capture.status='available'
    JOIN material_versions version ON version.source_version_id=capture.id
    JOIN materials material ON material.current_version_id=version.id AND material.source_id=origin.source_id
    JOIN material_links link ON link.material_id=material.id AND link.subject_type='project' AND link.subject_id=$1 AND link.confirmed
    JOIN sources source ON source.id=origin.source_id
    JOIN projects p ON p.id=$1 AND p.id=link.subject_id AND p.redirected_to IS NULL AND p.payload->>'identityStatus'='confirmed'
    WHERE ${pendingPredicate} AND origin.project_id IN (SELECT id FROM project_aliases)
      AND GREATEST(display.width,display.height)>=720
      AND EXISTS(SELECT 1 FROM regions city WHERE city.id=p.city_id)
      AND EXISTS(SELECT 1 FROM regions region WHERE region.id=p.region_id)`, parameters)).rows[0]!.total;
  const offset = (page-1)*pageSize;
  const pendingLimit = Math.max(0,Math.min(pageSize,pendingTotal-offset));
  const pending = pendingLimit ? (await getPool().query<{ id: string; width: number; height: number }>(
    `${projectImageScopeSql}
     SELECT DISTINCT ON (origin.asset_id) origin.asset_id AS id,display.width,display.height FROM canonical_origins origin
     JOIN image_assets a ON a.id=origin.asset_id
     JOIN image_display_derivatives display ON display.asset_id=a.id AND display.observed_sha256=origin.observed_sha256
     JOIN jobs original_job ON original_job.id=origin.job_id AND original_job.status='completed' AND NOT original_job.cancel_requested
     JOIN source_versions capture ON capture.id=origin.source_version_id AND capture.source_id=origin.source_id AND capture.status='available'
     JOIN material_versions version ON version.source_version_id=capture.id
     JOIN materials material ON material.current_version_id=version.id AND material.source_id=origin.source_id
     JOIN material_links link ON link.material_id=material.id AND link.subject_type='project' AND link.subject_id=$1 AND link.confirmed
     JOIN sources source ON source.id=origin.source_id JOIN projects p ON p.id=$1 AND p.id=link.subject_id
     WHERE ${pendingPredicate} AND origin.project_id IN (SELECT id FROM project_aliases)
       AND GREATEST(display.width,display.height)>=720
       AND EXISTS(SELECT 1 FROM regions city WHERE city.id=p.city_id)
       AND EXISTS(SELECT 1 FROM regions region WHERE region.id=p.region_id)
     ORDER BY origin.asset_id,origin.observed_at DESC LIMIT $4 OFFSET $5`,
    [...parameters,pendingLimit,offset])).rows : [];
  const acceptedOffset = Math.max(0,offset-pendingTotal);
  const acceptedLimit = pageSize-pendingLimit;
  const selected = acceptedLimit ? await getPool().query<{ id: string; width: number; height: number; category: ImageReviewVerdict['category']; beauty_score: number; confidence: number; result: ImageReviewResult; publishable: boolean }>(
    `${projectImageScopeSql}
     SELECT a.id,COALESCE(public_file.width,a.width) AS width,COALESCE(public_file.height,a.height) AS height,
       r.category,r.beauty_score,r.confidence,r.result,(public_file.storage_key IS NOT NULL) AS publishable FROM current_reviews r
     JOIN projects p ON p.id=$1 JOIN image_assets a ON a.id=r.asset_id
     LEFT JOIN LATERAL (${publicImageFileSql()}) public_file ON true WHERE ${where}${publicFilter}
     ORDER BY r.beauty_score DESC,a.id ASC LIMIT $4 OFFSET $5`, [...parameters,acceptedLimit,acceptedOffset])
    : { rows: [] };
  const ids = [...pending.map(row => row.id),...selected.rows.map(row => row.id)];
  const origins = ids.length ? (await getPool().query<{ asset_id: string; source_id: string; name: string; source_url: string; rights: string; observed_at: Date }>(
    `${projectImageScopeSql}
     SELECT o.asset_id,o.source_id,s.name,o.source_url,s.rights,min(o.observed_at) AS observed_at FROM canonical_origins o JOIN sources s ON s.id=o.source_id
     WHERE o.asset_id=ANY($4::text[]) GROUP BY o.asset_id,o.source_id,s.name,o.source_url,s.rights ORDER BY o.asset_id,o.source_id,o.source_url`, [...parameters,ids])).rows : [];
  const pendingItems: AcceptedProjectImage[] = pending.map(row => ({ id: row.id,width: row.width,height: row.height,category: null,
    beautyScore: 0,confidence: 0,reviewStatus: 'pending',publication: 'public',
    imageUrl: `/api/images/${encodeURIComponent(projectId)}/${encodeURIComponent(row.id)}`,
    origins: origins.filter(origin => origin.asset_id===row.id).map(origin => ({ sourceId: origin.source_id,
      sourceName: origin.name,sourceUrl: safeAttributionUrl(origin.source_url),rights: origin.rights,observedAt: origin.observed_at.toISOString() })) }));
  const acceptedItems: AcceptedProjectImage[] = selected.rows.map(row => ({ id: row.id,width: row.width,height: row.height,category: row.category,
    beautyScore: row.beauty_score,confidence: row.confidence,reviewedAt: row.result.reviewedAt,reviewStatus: 'verified',
    publication: row.publishable ? 'public' : 'metadata_only',
    imageUrl: row.publishable ? `/api/images/${encodeURIComponent(projectId)}/${encodeURIComponent(row.id)}` : null,
    origins: origins.filter(origin => origin.asset_id===row.id).map(origin => ({ sourceId: origin.source_id,
      sourceName: origin.name,sourceUrl: safeAttributionUrl(origin.source_url),rights: origin.rights,observedAt: origin.observed_at.toISOString() })) }));
  return { items: [...pendingItems,...acceptedItems],total: pendingTotal+total,page,pageSize };
}

/** Staff may read retained exact-origin bytes without a gallery publication/review grant. */
export async function readPublicProjectImage(projectId: string, imageId: string, actor?: Actor): Promise<{ bytes: Uint8Array; mediaType: ImageAsset['mediaType'] } | null> {
  if (actor && (!actor.id || !['admin','analyst'].includes(actor.role))) throw new Error('Требуется учетная запись сотрудника');
  const selected = await getPool().query<{ storage_key: string; media_type: ImageAsset['mediaType']; byte_length: number; sha256: string }>(
    `${projectImageScopeSql}
     SELECT public_file.storage_key,public_file.media_type,public_file.byte_length,public_file.sha256
     ${actor ? `FROM projects p JOIN image_assets a ON a.id=$4
       JOIN LATERAL (${publicImageFileSql(true)}) public_file ON true WHERE p.id=$1`
       : `FROM current_reviews r JOIN projects p ON p.id=$1 JOIN image_assets a ON a.id=r.asset_id
       JOIN LATERAL (${publicImageFileSql()}) public_file ON true
       WHERE a.id=$4 AND r.relevance='project' AND ${projectGallerySubjectSql}`} LIMIT 1`,
    [projectId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION,imageId]);
  let row = selected.rows[0];
  if (!row && !actor) {
    row = (await getPool().query<{ storage_key: string; media_type: ImageAsset['mediaType']; byte_length: number; sha256: string }>(
      `${projectImageScopeSql}
       SELECT display.storage_key,display.media_type,display.byte_length,display.sha256
       FROM canonical_origins origin JOIN image_assets a ON a.id=origin.asset_id
       JOIN image_display_derivatives display ON display.asset_id=a.id AND display.observed_sha256=origin.observed_sha256
       JOIN jobs original_job ON original_job.id=origin.job_id AND original_job.dataset=${getActiveDatasetSql()}
         AND original_job.status='completed' AND NOT original_job.cancel_requested
       JOIN source_versions capture ON capture.id=origin.source_version_id AND capture.source_id=origin.source_id AND capture.status='available'
       JOIN material_versions version ON version.source_version_id=capture.id
       JOIN materials material ON material.current_version_id=version.id AND material.source_id=origin.source_id
       JOIN material_links link ON link.material_id=material.id AND link.subject_type='project' AND link.subject_id=$1 AND link.confirmed
       JOIN sources source ON source.id=origin.source_id
       JOIN projects p ON p.id=$1 AND p.id=link.subject_id AND p.redirected_to IS NULL AND p.payload->>'identityStatus'='confirmed'
       WHERE origin.asset_id=$4 AND origin.project_id IN (SELECT id FROM project_aliases)
         AND origin.native_project_gallery AND origin.placement='project_gallery' AND origin.identity_status='matched'
         AND origin.ai_use_permitted AND origin.public_display_permitted AND origin.status='stored'
         AND original_job.kind='fetch' AND original_job.payload#>>'{payload,operation}'='image'
         AND original_job.subject_type='project' AND original_job.subject_id=origin.project_id AND origin.source_version_id=ANY(original_job.input_version_ids)
        AND EXISTS(SELECT 1 FROM jobs review_job WHERE review_job.dataset=${getActiveDatasetSql()} AND review_job.kind='fetch'
          AND review_job.status IN ('queued','running','waiting') AND NOT review_job.cancel_requested
          AND review_job.subject_type='project' AND review_job.subject_id=origin.project_id
          AND review_job.payload#>>'{payload,purpose}'='image_policy_review'
          AND review_job.payload#>>'{payload,assetId}'=origin.asset_id
          AND review_job.payload#>>'{payload,reviewPolicyVersion}'=$3
          AND origin.source_version_id=ANY(review_job.input_version_ids))
         AND (source.adapter_id IN ('homeportal-search','homeportal-detail','krisha-projects')
           OR (${currentOwnProjectWebsiteCaptureSql('p')}))
         AND COALESCE(source.payload#>>'{config,publicImages}','true')<>'false'
         AND COALESCE(source.payload#>>'{config,aiUse}','true')<>'false'
         AND COALESCE(capture.payload#>>'{metadata,publicImagesPermitted}','true')<>'false'
         AND COALESCE(capture.payload#>>'{metadata,aiUsePermitted}','true')<>'false'
         AND COALESCE(version.payload#>>'{metadata,publicImagesPermitted}','true')<>'false'
         AND COALESCE(version.payload#>>'{metadata,aiUsePermitted}','true')<>'false'
         AND NOT EXISTS(SELECT 1 FROM current_reviews reviewed WHERE reviewed.asset_id=origin.asset_id AND reviewed.project_id=origin.project_id)
         AND GREATEST(display.width,display.height)>=720
         AND EXISTS(SELECT 1 FROM regions city WHERE city.id=p.city_id)
         AND EXISTS(SELECT 1 FROM regions region WHERE region.id=p.region_id)
       ORDER BY origin.observed_at DESC LIMIT 1`, [projectId,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION,imageId])).rows[0];
  }
  if (!row) return null;
  const bytes = await storage.get(row.storage_key);
  if (bytes.byteLength !== row.byte_length || createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
    throw new Error('Сохранённые байты изображения не соответствуют разрешённому исходному варианту');
  }
  return { bytes, mediaType: row.media_type };
}

export type AdPreviewReviewClaim = { status: 'cached'; result: AdPreviewResult }
  | { status: 'busy'; retryAt: string } | { status: 'claimed'; token: string };

export async function claimNativeAdPreviewReview(projectId: string, assetId: string, originId: string, observedSha256: string): Promise<AdPreviewReviewClaim> {
  if (!/^[a-f0-9]{64}$/u.test(observedSha256)) throw new Error('Некорректное проверочное значение рекламного изображения');
  return transaction(async client => {
    const token = randomUUID();
    const claim = await client.query(`INSERT INTO image_reviews(project_id,asset_id,model,policy_version,status,origin_id,claim_token,lease_until,context_hash)
      VALUES($1,$2,$3,$4,'reviewing',$5,$6,now()+($7::integer * interval '1 millisecond'),$8)
      ON CONFLICT(project_id,asset_id,model,policy_version) DO UPDATE SET status='reviewing',origin_id=EXCLUDED.origin_id,
        claim_token=EXCLUDED.claim_token,lease_until=EXCLUDED.lease_until,context_hash=EXCLUDED.context_hash,error=NULL,updated_at=now()
      WHERE image_reviews.status='failed' OR (image_reviews.status='reviewing' AND image_reviews.lease_until<=now())
        OR (image_reviews.status='completed' AND image_reviews.context_hash IS DISTINCT FROM EXCLUDED.context_hash)
      RETURNING claim_token`,[projectId,assetId,IMAGE_REVIEW_MODEL,AD_PREVIEW_POLICY_VERSION,originId,token,reviewLeaseMs,observedSha256]);
    if (claim.rowCount) return { status: 'claimed',token };
    const row = (await client.query<{ status: string; result: unknown; lease_until: Date }>(
      'SELECT status,result,lease_until FROM image_reviews WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4',
      [projectId,assetId,IMAGE_REVIEW_MODEL,AD_PREVIEW_POLICY_VERSION])).rows[0]!;
    return row.status === 'completed' ? { status: 'cached',result: adPreviewResultSchema.parse(row.result) }
      : { status: 'busy',retryAt: row.lease_until.toISOString() };
  });
}

export async function completeNativeAdPreviewReview(projectId: string, assetId: string, token: string, result: AdPreviewResult): Promise<void> {
  const checked = adPreviewResultSchema.parse(result);
  const saved = await getPool().query(`UPDATE image_reviews SET status='completed',relevance=NULL,category=NULL,beauty_score=NULL,confidence=NULL,result=$6,
    error=NULL,claim_token=NULL,lease_until=NULL,updated_at=now()
    WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4 AND claim_token=$5 AND context_hash=$7`,
  [projectId,assetId,IMAGE_REVIEW_MODEL,AD_PREVIEW_POLICY_VERSION,token,JSON.stringify(checked),checked.observedSha256]);
  if (saved.rowCount !== 1) throw new Error('Потеряна аренда проверки рекламного изображения');
}

export async function failNativeAdPreviewReview(projectId: string, assetId: string, token: string, error: string): Promise<void> {
  await getPool().query(`UPDATE image_reviews SET status='failed',error=$6,claim_token=NULL,lease_until=NULL,updated_at=now()
    WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4 AND claim_token=$5`,
  [projectId,assetId,IMAGE_REVIEW_MODEL,AD_PREVIEW_POLICY_VERSION,token,error]);
}

interface NativeAdOriginRow {
  job_id: string; origin_id: string; material_id: string; material_version_id: string; source_version_id: string; project_id: string;
  target_city: string | null; project_city: string; source_id: string; source_url: string; material_url: string; image_url: string; observed_at: Date;
  provenance: SourceImageCandidate['provenance']; placement: SourceImageCandidate['placement']; metadata: Record<string,unknown>;
  external_id: string; capture_sha256: string;
  image_id: string | null; observed_sha256: string | null; storage_key: string | null; media_type: ImageAsset['mediaType'] | null;
  byte_length: number | null; width: number | null; height: number | null; review_result: unknown;
}

// Exact capture bytes are linked through immutable observations, not the first canonical source-version hash.
// checkedAt and document.fetchedAt can differ; equality of timestamps is not capture identity.
const nativeAdOriginsSql = (savedContent = false) => `SELECT origin.job_id,origin.id AS origin_id,origin.observed_at,origin.source_id,origin.source_url,origin.image_url,
    m.id AS material_id,mv.id AS material_version_id,mv.source_version_id,p.id AS project_id,
    mv.payload#>>'{metadata,target,city}' AS target_city,p.payload->>'city' AS project_city,
    origin.provenance,origin.placement,record.external_id,m.payload->>'url' AS material_url,
    jsonb_build_object('id',mv.payload#>'{metadata,id}','creativeImageStatus',mv.payload#>'{metadata,creativeImageStatus}',
      'creativeImageIdentities',mv.payload#>'{metadata,creativeImageIdentities}','transport',mv.payload#>'{metadata,transport}',
      'verifiedFilters',jsonb_build_object('country',mv.payload#>'{metadata,verifiedFilters,country}')) AS metadata,
    substring(origin.provenance->>'locator' FROM ':capture-sha256:([a-f0-9]{64})(?::|$)') AS capture_sha256,
    a.id AS image_id,origin.observed_sha256,
    CASE WHEN origin.observed_sha256=a.sha256 THEN a.storage_key ELSE variant.storage_key END AS storage_key,
    CASE WHEN origin.observed_sha256=a.sha256 THEN a.media_type ELSE variant.media_type END AS media_type,
    CASE WHEN origin.observed_sha256=a.sha256 THEN a.byte_length ELSE variant.byte_length END AS byte_length,
    CASE WHEN origin.observed_sha256=a.sha256 THEN a.width ELSE variant.width END AS width,
    CASE WHEN origin.observed_sha256=a.sha256 THEN a.height ELSE variant.height END AS height,
    review.result AS review_result
  FROM image_origins origin JOIN sources source ON source.id=origin.source_id
  JOIN source_versions version ON version.id=origin.source_version_id AND version.source_id=source.id
  JOIN source_records record ON record.id=version.source_record_id AND record.source_id=source.id
  JOIN material_versions mv ON mv.source_version_id=version.id
  JOIN materials m ON m.id=mv.material_id AND m.source_id=source.id
  ${savedContent ? '' : "JOIN material_links link ON link.material_id=m.id AND link.subject_type='project' AND link.subject_id=origin.project_id AND link.confirmed"}
  JOIN projects p ON p.id=origin.project_id
  LEFT JOIN image_assets a ON a.id=origin.asset_id
  LEFT JOIN image_asset_hashes variant ON variant.sha256=origin.observed_sha256 AND variant.asset_id=a.id
  LEFT JOIN image_reviews review ON review.project_id=p.id AND review.asset_id=a.id AND review.model='${IMAGE_REVIEW_MODEL}'
    AND review.policy_version='${AD_PREVIEW_POLICY_VERSION}' AND review.status='completed'
  WHERE origin.placement='advertisement' AND origin.identity_status='matched'
    AND source.adapter_id IN ('meta-ads','google-ads') AND source.id=source.adapter_id
    ${savedContent ? '' : `AND origin.public_display_permitted AND origin.ai_use_permitted AND source.enabled
      AND COALESCE(source.payload#>>'{config,publicImages}','true')<>'false'
      AND COALESCE(mv.payload#>>'{metadata,publicImagesPermitted}','true')<>'false'`}
    AND m.dataset=${getActiveDatasetSql()} AND m.kind='advertisement' AND mv.payload->>'extractionStatus' IN ('ready','partial')
    AND COALESCE(m.payload->>'synthetic','false')<>'true'
    AND p.dataset=${getActiveDatasetSql()} AND COALESCE(p.payload->>'synthetic','false')<>'true'
    ${savedContent ? '' : "AND p.redirected_to IS NULL AND p.payload->>'identityStatus'='confirmed'"}
    AND EXISTS(SELECT 1 FROM regions city WHERE city.id=p.city_id ${savedContent ? '' : 'AND city.public_enabled'})
    AND EXISTS(SELECT 1 FROM regions region WHERE region.id=p.region_id ${savedContent ? '' : 'AND region.public_enabled'})
    AND EXISTS(SELECT 1 FROM fetch_observations observation
      WHERE observation.source_record_id=record.id AND observation.source_version_id=version.id
        AND observation.raw_hash=substring(origin.provenance->>'locator' FROM ':capture-sha256:([a-f0-9]{64})(?::|$)')
        AND observation.status='available' AND observation.http_status BETWEEN 200 AND 299)`;

function nativeAdOriginProof(row: NativeAdOriginRow): { creativeId: string; captureSha256: string } | null {
  if (!row.metadata || typeof row.metadata !== 'object' || Array.isArray(row.metadata)) return null;
  const proof = nativeAdvertisementImageCapture({ sourceId: row.source_id,sourceUrl: row.material_url,metadata: row.metadata,
    candidate: { url: row.image_url,placement: row.placement,provenance: row.provenance } });
  return proof && proof.creativeId === row.external_id && proof.captureSha256 === row.capture_sha256 ? proof : null;
}

function nativeAdPreviewContext(rows: NativeAdOriginRow[],originIds: string[]): { creativeId: string; observedSha256: string | null } | null {
  const verified = rows.flatMap(row => {
    const proof = nativeAdOriginProof(row);
    return proof ? [{ id: row.origin_id,creativeId: proof.creativeId,observedSha256: row.observed_sha256 }] : [];
  });
  const first = verified[0];
  return first && originIds.every(id => verified.some(row => row.id === id))
    && verified.every(row => row.creativeId === first.creativeId && row.observedSha256 === first.observedSha256)
    ? { creativeId: first.creativeId,observedSha256: first.observedSha256 } : null;
}

/** Collection-only lookup; it neither creates an origin nor grants access to an unverified candidate. */
export async function readNativeAdPreviewJobContext(jobId: string, originIds: string[]): Promise<{ creativeId: string; observedSha256: string | null } | null> {
  if (!originIds.length) return null;
  const rows = (await getPool().query<NativeAdOriginRow>(`${nativeAdOriginsSql()} AND origin.job_id=$1 AND mv.id=m.current_version_id`,[jobId])).rows;
  return nativeAdPreviewContext(rows,originIds);
}

/** Admit only complete current native origins before the shared dispatcher limit; no downloaded JPEG is required. */
export async function readPriorityNativeAdPreviewJobs(): Promise<Set<string>> {
  const result = await getPool().query<NativeAdOriginRow & { origin_ids: string[] }>(`WITH pending_ad_jobs AS (
    SELECT job.id,job.subject_id,job.source_id,job.input_version_ids,job.next_run_at FROM jobs job
    WHERE job.dataset=${getActiveDatasetSql()} AND job.kind='fetch' AND job.status IN ('queued','running') AND NOT job.cancel_requested
      AND job.subject_type='project' AND job.source_id IN ('meta-ads','google-ads')
      AND job.payload#>>'{payload,operation}'='image' AND job.payload#>>'{payload,reviewPurpose}'='advertisement_preview'
      AND NOT EXISTS(SELECT 1 FROM unnest(job.dependencies) dependency_id(id) LEFT JOIN jobs dependency ON dependency.id=dependency_id.id
        WHERE dependency.status IS DISTINCT FROM 'completed')
  ), native_origins AS (
    ${nativeAdOriginsSql()}
      AND mv.id=m.current_version_id AND source.payload#>'{config,aiUse}'='true'::jsonb
      AND mv.payload#>'{metadata,aiUsePermitted}'='true'::jsonb
      AND EXISTS(SELECT 1 FROM pending_ad_jobs job WHERE job.id=origin.job_id AND job.subject_id=origin.project_id
        AND job.source_id=origin.source_id AND origin.source_version_id=ANY(job.input_version_ids))
      AND (review.result IS NULL OR review.result->>'observedSha256' IS DISTINCT FROM origin.observed_sha256
        OR (review.result#>'{verdict,safeForPublicAdPreview}'='true'::jsonb
          AND CASE WHEN jsonb_typeof(review.result#>'{verdict,confidence}')='number'
            THEN (review.result#>>'{verdict,confidence}')::numeric BETWEEN 0.8 AND 1 ELSE false END))
  ), job_origins AS (
    SELECT origin.job_id,array_agg(origin.id ORDER BY origin.id) AS origin_ids
    FROM image_origins origin JOIN pending_ad_jobs job ON job.id=origin.job_id GROUP BY origin.job_id
  ), candidates AS (
    SELECT job.id,origins.origin_ids FROM pending_ad_jobs job JOIN job_origins origins ON origins.job_id=job.id
    WHERE NOT EXISTS(SELECT 1 FROM unnest(origins.origin_ids) expected(id)
      WHERE NOT EXISTS(SELECT 1 FROM native_origins proof WHERE proof.job_id=job.id AND proof.origin_id=expected.id))
    ORDER BY job.next_run_at,job.id LIMIT 1000
  )
  SELECT proof.*,candidate.origin_ids FROM native_origins proof JOIN candidates candidate ON candidate.id=proof.job_id`);
  const groups = new Map<string,typeof result.rows>();
  for (const row of result.rows) {
    const group = groups.get(row.job_id) ?? [];
    group.push(row);groups.set(row.job_id,group);
  }
  const admitted = new Set<string>();
  for (const [jobId,rows] of groups) if (nativeAdPreviewContext(rows,rows[0]!.origin_ids)) admitted.add(jobId);
  return admitted;
}

async function publicMaterialAdImages(materialId: string,selectedMaterialVersionId: string,imageId?: string): Promise<NativeAdOriginRow[]> {
  const rows = (await getPool().query<NativeAdOriginRow>(`SELECT DISTINCT ON(image_id) * FROM (${nativeAdOriginsSql(true)}
    AND m.id=$1 AND mv.id=$2 AND ($3::text IS NULL OR a.id=$3)
    AND origin.observed_sha256 IS NOT NULL AND a.id IS NOT NULL
    AND (origin.observed_sha256=a.sha256 OR variant.storage_key IS NOT NULL)) material_images
    ORDER BY image_id,observed_at DESC,origin_id LIMIT 100`,
  [materialId,selectedMaterialVersionId,imageId ?? null])).rows;
  return rows.filter(row => !!row.image_id && !!row.storage_key && !!row.media_type && !!row.width && !!row.height
    && !!row.byte_length && !!nativeAdOriginProof(row));
}

export async function listMaterialAdvertisementImages(materialId: string,selectedMaterialVersionId: string): Promise<{
  imageId: string; width: number; height: number; imageUrl: string;
}[]> {
  return (await publicMaterialAdImages(materialId,selectedMaterialVersionId)).map(row => ({
    imageId: row.image_id!,width: row.width!,height: row.height!,
    imageUrl: `/api/materials/${encodeURIComponent(materialId)}/advertisement-images/${encodeURIComponent(selectedMaterialVersionId)}/${encodeURIComponent(row.image_id!)}`,
  }));
}

/** Read-only archive lookup: no remote fetch, classifier or permission mutation is reachable here. */
export async function readPublicMaterialAdvertisementImage(materialId: string,selectedMaterialVersionId: string,imageId: string): Promise<{
  bytes: Uint8Array; mediaType: ImageAsset['mediaType'];
} | null> {
  const row = (await publicMaterialAdImages(materialId,selectedMaterialVersionId,imageId))[0];
  if (!row?.storage_key || !row.media_type) return null;
  const bytes = await storage.get(row.storage_key);
  if (bytes.byteLength !== row.byte_length || createHash('sha256').update(bytes).digest('hex') !== row.observed_sha256) {
    throw new Error('Сохранённые байты рекламного изображения не соответствуют разрешённому исходному варианту');
  }
  return { bytes,mediaType: row.media_type };
}

export const NATIVE_AD_IMAGE_QUOTATION_POLICY = 'native-ad-image-quotation-1';
const nativeImageQuotationPrefix = 'public-native-ad-image-quotation:';
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const imageBoundsSchema = z.tuple([z.number().int().nonnegative(),z.number().int().nonnegative(),z.number().int().positive(),z.number().int().positive()]);
const nativeImageOcrSchema = z.object({
  policyVersion: z.string().regex(/^native-ad-image-ocr-\d+$/u),model: z.string().min(1).max(100),
  status: z.enum(['ready','partial']),
  sourceId: z.enum(['meta-ads','google-ads']),nativeId: z.string().regex(/^(?:\d{3,30}|CR\d+)$/u),
  imageId: z.string().regex(/^image-[a-f0-9]{64}$/u),observedSha256: digestSchema,
  materialVersionId: z.string().min(1),parentMaterialVersionId: z.string().min(1),sourceVersionId: z.string().min(1),
  projectId: z.string().min(1),originId: z.string().min(1),sourceUrl: z.string().url(),captureSha256: digestSchema,
  rawOcrHash: digestSchema,storageKey: z.string(),
  width: z.number().int().positive().max(16_000),height: z.number().int().positive().max(16_000),
  blocks: z.array(z.object({ start: z.number().int().nonnegative(),end: z.number().int().positive(),bbox: imageBoundsSchema }).strict()).max(150),
  quote: z.object({ policyVersion: z.string().regex(/^native-ad-image-quotation-\d+$/u),text: z.string().min(1).max(90),
    start: z.number().int().nonnegative(),end: z.number().int().positive(),bbox: imageBoundsSchema }).strict().nullable(),
}).strict();
export type NativeAdImageOcrReading = z.infer<typeof nativeImageOcrSchema>;
export interface NativeAdImageOcrContext {
  materialId: string; materialVersionId: string; sourceVersionId: string; projectId: string;
  sourceId: 'meta-ads' | 'google-ads'; nativeId: string; imageId: string; observedSha256: string;
  originId: string; sourceUrl: string; captureSha256: string;
  storageKey: string; mediaType: ImageAsset['mediaType']; byteLength: number; width: number; height: number;
}

export function hasNativeAdImageQuotationPurpose(version: MaterialVersion): boolean {
  return version.metadata?.nativeAdImageOcr !== undefined
    || version.fragments.some(fragment => fragment.locator?.startsWith(nativeImageQuotationPrefix));
}

export function nativeAdImageQuotationLocator(reading: NativeAdImageOcrReading): string {
  return `${nativeImageQuotationPrefix}${reading.imageId}:${reading.observedSha256}:text:${reading.quote?.start}-${reading.quote?.end}`;
}

/** Private metadata only. Literal text and bounds are verified against the archived transcript before writing this descriptor. */
export function nativeAdImageOcrReadings(metadata: MaterialVersion['metadata']): NativeAdImageOcrReading[] {
  const values = metadata?.nativeAdImageOcr;
  if (!Array.isArray(values) || values.length > 100) return [];
  return values.flatMap(value => {
    const parsed = nativeImageOcrSchema.safeParse(value);
    if (!parsed.success) return [];
    const reading = parsed.data;
    const bounds = (box: readonly number[]) => box[0]! < box[2]! && box[1]! < box[3]! && box[2]! <= reading.width && box[3]! <= reading.height;
    if (reading.width * reading.height > 32_000_000 || reading.storageKey !== `private/${reading.rawOcrHash.slice(0,2)}/${reading.rawOcrHash}`
      || reading.blocks.some((block,index) => block.end <= block.start || !bounds(block.bbox) || index > 0 && block.start < reading.blocks[index-1]!.end)
      || reading.quote && (reading.quote.end-reading.quote.start !== reading.quote.text.length || !bounds(reading.quote.bbox))) return [];
    return [reading];
  });
}

/** Every non-whitespace character must come from an admitted, literal OCR block. */
export function nativeAdImageQuotationBounds(text: string,blocks: NativeAdImageOcrReading['blocks'],start: number,end: number): [number,number,number,number] | null {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > text.length) return null;
  const covered = blocks.filter(block=>block.start < end && block.end > start);
  if (!covered.length) return null;
  let cursor = start;
  for (const block of covered) {
    if (text.slice(cursor,Math.max(cursor,block.start)).trim()) return null;
    cursor = Math.max(cursor,Math.min(end,block.end));
  }
  if (text.slice(cursor,end).trim()) return null;
  return [Math.min(...covered.map(block=>block.bbox[0])),Math.min(...covered.map(block=>block.bbox[1])),
    Math.max(...covered.map(block=>block.bbox[2])),Math.max(...covered.map(block=>block.bbox[3]))];
}

/** The same metadata-only current grant is used before OCR, before save and by both public and analytical readers. */
export async function readNativeAdImageOcrContexts(input: {
  materialId?: string; sourceVersionId?: string; materialVersionIds?: string[]; imageId?: string; observedSha256?: string; currentOnly?: boolean;
}): Promise<NativeAdImageOcrContext[]> {
  if (!input.materialId && !input.sourceVersionId) return [];
  const rows = (await getPool().query<NativeAdOriginRow>(`${nativeAdOriginsSql()}
    AND ($1::text IS NULL OR m.id=$1) AND ($2::text IS NULL OR mv.source_version_id=$2) AND ($3::text[] IS NULL OR mv.id=ANY($3))
    AND ($4::text IS NULL OR a.id=$4) AND ($5::text IS NULL OR origin.observed_sha256=$5)
    AND (NOT $6::boolean OR mv.id=m.current_version_id)
    AND source.payload#>>'{config,publicQuotations}'='true' AND source.payload#>>'{config,aiUse}'='true'
    AND COALESCE(m.payload#>>'{metadata,aiUsePermitted}','true')<>'false'
    AND COALESCE(m.payload#>>'{metadata,publicImagesPermitted}','true')<>'false'
    AND COALESCE(m.payload#>>'{metadata,publicQuotationsPermitted}','true')<>'false'
    AND COALESCE(mv.payload#>>'{metadata,aiUsePermitted}','true')<>'false'
    AND COALESCE(mv.payload#>>'{metadata,publicQuotationsPermitted}','true')<>'false'
    AND origin.status='reviewed'
    AND mv.payload#>>'{metadata,target,projectId}'=p.id
    AND NOT EXISTS(SELECT 1 FROM material_links other WHERE other.material_id=m.id AND other.confirmed
      AND other.subject_type='project' AND other.subject_id<>p.id)
    AND NOT EXISTS(SELECT 1 FROM jobs cancelled WHERE cancelled.id=origin.job_id AND (cancelled.cancel_requested OR cancelled.status='cancelled'))
    AND origin.observed_sha256 IS NOT NULL AND a.id IS NOT NULL
    AND review.result->>'observedSha256'=origin.observed_sha256
    AND (origin.observed_sha256=a.sha256 OR variant.storage_key IS NOT NULL)
    ORDER BY mv.id,origin.observed_at DESC,origin.id LIMIT 1000`,
  [input.materialId??null,input.sourceVersionId??null,input.materialVersionIds??null,input.imageId??null,input.observedSha256??null,input.currentOnly!==false])).rows;
  const found = new Map<string,NativeAdImageOcrContext>();
  for (const row of rows) {
    const review = adPreviewResultSchema.safeParse(row.review_result);
    if (!row.image_id || !row.observed_sha256 || !row.storage_key || !row.media_type || !row.width || !row.height || !row.byte_length
      || !row.target_city || row.target_city.normalize('NFKC').trim().toLowerCase() !== row.project_city.normalize('NFKC').trim().toLowerCase()
      || row.source_url!==row.provenance?.sourceUrl || !nativeAdOriginProof(row) || !review.success || review.data.observedSha256 !== row.observed_sha256 || !isSafeAdPreview(review.data)) continue;
    const key = `${row.material_version_id}:${row.image_id}:${row.observed_sha256}`;
    if (found.has(key)) continue;
    found.set(key,{
      materialId: row.material_id,materialVersionId: row.material_version_id,sourceVersionId: row.source_version_id,projectId: row.project_id,
      sourceId: row.source_id as NativeAdImageOcrContext['sourceId'],nativeId: row.external_id,imageId: row.image_id,observedSha256: row.observed_sha256,
      originId: row.origin_id,sourceUrl: row.material_url,captureSha256: row.capture_sha256,
      storageKey: row.storage_key,mediaType: row.media_type,byteLength: row.byte_length,width: row.width,height: row.height,
    });
  }
  const selected = [...found.values()];
  if (input.currentOnly !== false || !selected.length) return selected;
  const current = await readNativeAdImageOcrContexts({ materialId: input.materialId,sourceVersionId: input.sourceVersionId,
    imageId: input.imageId,observedSha256: input.observedSha256 });
  return selected.filter(context=>current.some(now=>now.materialId===context.materialId && now.sourceVersionId===context.sourceVersionId
    && now.projectId===context.projectId && now.sourceId===context.sourceId && now.nativeId===context.nativeId
    && now.imageId===context.imageId && now.observedSha256===context.observedSha256));
}

export async function readCachedNativeAdImageOcr(context: NativeAdImageOcrContext): Promise<{ text: string; reading: NativeAdImageOcrReading } | null> {
  if (!/^[a-f0-9]{64}$/u.test(context.observedSha256)) return null;
  const rows = await getPool().query<{ reading: unknown }>(`SELECT reading FROM material_versions mv
    JOIN materials m ON m.id=mv.material_id CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(mv.payload#>'{metadata,nativeAdImageOcr}')='array' THEN mv.payload#>'{metadata,nativeAdImageOcr}' ELSE '[]'::jsonb END) reading
    WHERE m.dataset=${getActiveDatasetSql()} AND m.source_id IN ('meta-ads','google-ads')
      AND m.source_id=$3 AND reading->>'sourceId'=$3 AND reading->>'nativeId'=$4
      AND reading->>'observedSha256'=$1 AND reading->>'policyVersion'='native-ad-image-ocr-1' AND reading->>'model'=$2
    ORDER BY mv.created_at DESC LIMIT 100`,[context.observedSha256,IMAGE_REVIEW_MODEL,context.sourceId,context.nativeId]);
  for (const row of rows.rows) {
    const reading = nativeAdImageOcrReadings({ nativeAdImageOcr: [row.reading] })[0];
    if (!reading) continue;
    const text = Buffer.from(await storage.get(reading.storageKey)).toString('utf8');
    if (reading.blocks.some(block => block.end > text.length)) continue;
    return { text,reading };
  }
  return null;
}

/** No private OCR text, archive key or raw proof is returned by the public material DTO. */
export async function readPublicNativeAdImageQuotations(material: Material,versions = material.versions): Promise<Map<string,NativeAdImageOcrReading[]>> {
  const selected = versions.filter(hasNativeAdImageQuotationPurpose);
  const admitted = new Map<string,NativeAdImageOcrReading[]>();
  if (material.rights !== 'public' || material.kind !== 'advertisement' || !selected.length) return admitted;
  const contexts = await readNativeAdImageOcrContexts({ materialId: material.id,materialVersionIds: selected.map(version=>version.id),currentOnly: false });
  const current = new Map(contexts.map(context=>[`${context.materialVersionId}:${context.imageId}:${context.observedSha256}`,context]));
  for (const version of selected) {
    const readings: NativeAdImageOcrReading[] = [];
    for (const reading of nativeAdImageOcrReadings(version.metadata)) {
      const context = current.get(`${version.id}:${reading.imageId}:${reading.observedSha256}`);
      if (!reading.quote || reading.materialVersionId!==version.id || reading.policyVersion!=='native-ad-image-ocr-1' || reading.model!==IMAGE_REVIEW_MODEL
        || reading.quote.policyVersion!==NATIVE_AD_IMAGE_QUOTATION_POLICY || !context || context.sourceId!==reading.sourceId || context.nativeId!==reading.nativeId
        || context.projectId!==reading.projectId || context.sourceUrl!==reading.sourceUrl
        || context.sourceVersionId!==reading.sourceVersionId || reading.sourceVersionId!==version.sourceVersionId
        || context.width!==reading.width || context.height!==reading.height
        || !material.versions.some(parent=>parent.id===reading.parentMaterialVersionId && parent.sourceVersionId===reading.sourceVersionId)
        || !version.fragments.some(fragment=>fragment.public && fragment.text===reading.quote!.text
          && fragment.sourceVersionId===reading.sourceVersionId && fragment.extractionVersion===version.extractionVersion
          && fragment.locator===nativeAdImageQuotationLocator(reading)
          && fragment.bbox?.length===4 && fragment.bbox.every((value,index)=>value===reading.quote!.bbox[index]))) continue;
      // Historical bindings remain immutable; their exact origin must still be present and currently permitted.
      const origin = (await getPool().query<NativeAdOriginRow>(`${nativeAdOriginsSql()}
        AND m.id=$1 AND mv.id=$2 AND origin.id=$3 AND origin.observed_sha256=$4 AND origin.status='reviewed'
        AND NOT EXISTS(SELECT 1 FROM jobs cancelled WHERE cancelled.id=origin.job_id AND (cancelled.cancel_requested OR cancelled.status='cancelled'))`,
      [material.id,version.id,reading.originId,reading.observedSha256])).rows[0];
      if (!origin || origin.image_id!==reading.imageId || origin.project_id!==reading.projectId
        || origin.capture_sha256!==reading.captureSha256 || !nativeAdOriginProof(origin)) continue;
      const text = Buffer.from(await storage.get(reading.storageKey)).toString('utf8');
      const bbox = nativeAdImageQuotationBounds(text,reading.blocks,reading.quote.start,reading.quote.end);
      if (text.slice(reading.quote.start,reading.quote.end)!==reading.quote.text || !bbox
        || !bbox.every((value,index)=>value===reading.quote!.bbox[index])) continue;
      readings.push(reading);
    }
    if (readings.length) admitted.set(version.id,readings);
  }
  return admitted;
}

export function filterNativeAdImageQuotationFragments(version: MaterialVersion,readings: readonly NativeAdImageOcrReading[]): MaterialVersion['fragments'] {
  return version.fragments.filter(fragment=>!fragment.locator?.startsWith(nativeImageQuotationPrefix)
    || readings.some(reading=>reading.quote?.text===fragment.text && fragment.locator===nativeAdImageQuotationLocator(reading)));
}

/** Staff-only exact native photo originals. No gallery/review/publication grant is implied. */
async function staffFacebookPhotoRows(actor: Actor, materialId: string, versionId: string, imageId?: string) {
  if (!actor?.id || !['admin','analyst'].includes(actor.role)) throw new Error('Staff account required');
  const rows = (await getPool().query<{
    image_id: string; width: number; height: number; storage_key: string; media_type: ImageAsset['mediaType']; byte_length: number;
    observed_sha256: string; capture_sha256: string; capture_storage_key: string; source_url: string; image_url: string;
    provenance: SourceImageCandidate['provenance'];
  }>(`SELECT a.id AS image_id,COALESCE(variant.width,a.width) AS width,COALESCE(variant.height,a.height) AS height,
      CASE WHEN origin.observed_sha256=a.sha256 THEN a.storage_key ELSE variant.storage_key END AS storage_key,
      CASE WHEN origin.observed_sha256=a.sha256 THEN a.media_type ELSE variant.media_type END AS media_type,
      CASE WHEN origin.observed_sha256=a.sha256 THEN a.byte_length ELSE variant.byte_length END AS byte_length,
      origin.observed_sha256,mv.payload->>'rawHash' AS capture_sha256,mv.payload->>'storageKey' AS capture_storage_key,
      m.payload->>'url' AS source_url,origin.image_url,origin.provenance
    FROM materials m JOIN material_versions mv ON mv.material_id=m.id
    JOIN source_versions version ON version.id=mv.source_version_id AND version.source_id=m.source_id
    JOIN source_records record ON record.id=version.source_record_id AND record.material_id=m.id
    JOIN sources source ON source.id=m.source_id
    JOIN image_origins origin ON origin.source_version_id=version.id AND origin.source_id=m.source_id
    JOIN image_assets a ON a.id=origin.asset_id
    LEFT JOIN image_asset_hashes variant ON variant.asset_id=a.id AND variant.sha256=origin.observed_sha256
    WHERE m.dataset=${getActiveDatasetSql()} AND m.id=$1 AND mv.id=$2
      AND source.adapter_id='public-web-search' AND origin.placement='article'
      AND mv.payload->>'contentType'=$3 AND origin.source_url=m.payload->>'url'
      AND origin.observed_sha256 IS NOT NULL AND ($4::text IS NULL OR a.id=$4)
      AND EXISTS(SELECT 1 FROM fetch_observations observation WHERE observation.source_record_id=record.id
        AND observation.source_version_id=version.id AND observation.raw_hash=mv.payload->>'rawHash'
        AND observation.status='available' AND observation.http_status BETWEEN 200 AND 299)
    ORDER BY origin.observed_at DESC,origin.id LIMIT 100`,[materialId,versionId,FACEBOOK_PHOTO_TYPE,imageId??null])).rows;
  const admitted: typeof rows = [];
  const emitted = new Set<string>();
  for (const row of rows) {
    if (!row.storage_key || !row.capture_storage_key || !/^[a-f0-9]{64}$/u.test(row.observed_sha256)) continue;
    const raw = await storage.get(row.capture_storage_key);
    if (createHash('sha256').update(raw).digest('hex') !== row.capture_sha256) continue;
    try {
      const native = readFacebookPhoto({ body: raw,url: row.source_url,requestedUrl: row.source_url,contentType: FACEBOOK_PHOTO_TYPE,
        fetchedAt: '',status: 200,headers: { 'x-saq-capture-origin': 'gallery-dl','x-saq-status-origin': 'tool-success-not-publisher-http' } });
      if (native.photo.url !== row.image_url || row.provenance.sourceUrl !== row.source_url || row.provenance.quote !== row.image_url
        || row.provenance.locator !== `tool:gallery-dl:photo/url:capture-sha256:${row.capture_sha256}`) continue;
      if (!emitted.has(row.image_id)) {
        emitted.add(row.image_id);
        admitted.push(row);
      }
    } catch { /* A different capture/version/origin never grants this original. */ }
  }
  return admitted;
}
export async function listMaterialFacebookPhotos(actor: Actor, materialId: string, versionId: string) {
  return (await staffFacebookPhotoRows(actor,materialId,versionId)).map(row=>({
    imageId: row.image_id,width: row.width,height: row.height,
    imageUrl: `/api/materials/${encodeURIComponent(materialId)}/facebook-photos/${encodeURIComponent(versionId)}/${encodeURIComponent(row.image_id)}`,
  }));
}
export async function readMaterialFacebookPhoto(actor: Actor, materialId: string, versionId: string, imageId: string) {
  const row=(await staffFacebookPhotoRows(actor,materialId,versionId,imageId))[0];
  if(!row)return null;
  const bytes=await storage.get(row.storage_key);
  if(bytes.byteLength!==row.byte_length||createHash('sha256').update(bytes).digest('hex')!==row.observed_sha256)throw new Error('Native photo original SHA/length mismatch');
  return {bytes,mediaType:row.media_type};
}
