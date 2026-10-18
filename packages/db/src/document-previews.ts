import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getActiveDataset, getActiveDatasetSql } from '../../config/src/index.js';
import type { Actor, DurableJob } from '../../domain/src/index.js';
import { getPool } from './client.js';
import { createJobInState } from './queue.js';
import { readJob, readMaterial, readReferenceRows } from './reads.js';
import { getPublicMaterialFileMetadata } from './service.js';
import { emptyState } from './state.js';
import { storage } from './storage.js';

export const DOCUMENT_PREVIEW_RECIPE = 'pdftoppm-jpeg-1280-q75-1';
export const DOCUMENT_PREVIEW_MAX_SIDE = 1280;
export const DOCUMENT_PREVIEW_JPEG_QUALITY = 75;
export const DOCUMENT_PREVIEW_MAX_PAGE_BYTES = 2 * 1024 * 1024;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const documentPreviewReferenceSchema = z.object({
  operation: z.literal('image'),purpose: z.literal('document_preview'),
  materialId: z.string().min(1),materialVersionId: z.string().min(1),originalSha256: sha256,
  recipe: z.literal(DOCUMENT_PREVIEW_RECIPE),
  audience: z.literal('internal').optional(),
}).strict();
export type DocumentPreviewReference = z.infer<typeof documentPreviewReferenceSchema>;
export const documentPreviewManifestSchema = documentPreviewReferenceSchema.extend({
  status: z.enum(['pending','ready']),pageCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  pages: z.array(z.object({
    pageNumber: z.number().int().positive(),sha256,byteLength: z.number().int().positive().max(DOCUMENT_PREVIEW_MAX_PAGE_BYTES),
    width: z.number().int().positive().max(DOCUMENT_PREVIEW_MAX_SIDE),height: z.number().int().positive().max(DOCUMENT_PREVIEW_MAX_SIDE),
  }).strict()),
}).superRefine((value,context) => {
  if (value.pageCount === null && value.pages.length || value.pages.some((page,index) =>
    value.pageCount === null || page.pageNumber > value.pageCount || index > 0 && page.pageNumber <= value.pages[index-1]!.pageNumber)
    || value.status === 'ready' && (value.pageCount === null || value.pages.length !== value.pageCount)) {
    context.addIssue({ code: 'custom',message: 'Неполный или противоречивый набор страниц предпросмотра' });
  }
});
export type DocumentPreviewManifest = z.infer<typeof documentPreviewManifestSchema>;
export interface PublicDocumentPreview {
  status: 'ready' | 'pending' | 'unavailable'; pageCount: number | null;
  limitedToPages?: number;
  pages: { pageNumber: number; width: number; height: number; imageUrl: string }[];
}

function previewKey(reference: DocumentPreviewReference): string {
  return `document-preview-${createHash('sha256').update(JSON.stringify([
    reference.materialId,reference.materialVersionId,reference.originalSha256,reference.recipe,
    ...(reference.audience ? [reference.audience] : []),
  ])).digest('hex')}`;
}
function previewId(reference: DocumentPreviewReference): string {
  return `job-${createHash('sha256').update(previewKey(reference)).digest('hex').slice(0,40)}`;
}
export function documentPreviewJobReference(job: DurableJob): DocumentPreviewReference | null {
  const parsed = documentPreviewReferenceSchema.safeParse(job.payload);
  if (!parsed.success || job.kind !== 'fetch' || job.subject?.type !== 'material' || job.subject.id !== parsed.data.materialId
    || job.id !== previewId(parsed.data) || job.idempotencyKey !== previewKey(parsed.data)) return null;
  return parsed.data;
}
export function readDocumentPreviewManifest(job: DurableJob,reference: DocumentPreviewReference): DocumentPreviewManifest | null {
  const parsed = documentPreviewManifestSchema.safeParse(job.result);
  return parsed.success && job.id === previewId(reference) && previewId(parsed.data) === previewId(reference) && documentPreviewJobReference(job)
    ? parsed.data : null;
}

export interface DocumentPreviewOriginal {
  materialId: string; materialVersionId: string; sourceVersionId: string; sourceId: string | null;
  storageKey: string; sha256: string; contentType: string; maxPreviewPages: number | null;
}
/** Derivative admission is independent of ЖК association; full-file publication remains separate. */
export async function readPublicDocumentPreviewOriginal(materialId: string,materialVersionId?: string): Promise<DocumentPreviewOriginal | null> {
  const original = await getPublicMaterialFileMetadata(materialId,materialVersionId);
  if (original?.contentType.split(';')[0]?.trim().toLowerCase() === 'application/pdf') return { ...original,maxPreviewPages: null };
  const material = await readMaterial(materialId);
  if (!material || material.dataset !== getActiveDataset() || material.synthetic) return null;
  const version = material.versions.find(item => item.id === (materialVersionId ?? material.currentVersionId));
  if (!version || version.contentType.split(';')[0]?.trim().toLowerCase() !== 'application/pdf') return null;
  const source = (await readReferenceRows('sources')).find(item => item.id === material.sourceId);
  if (!source?.enabled || source.config.publicQuotations !== true) return null;
  const hash = version.storageKey?.match(/^private\/[a-f0-9]{2}\/([a-f0-9]{64})$/u)?.[1];
  if (!hash || hash !== version.rawHash || !version.storageKey) return null;
  // A quotation permission admits one lightweight cover, never the entire private catalogue or raw endpoint.
  return { materialId: material.id,materialVersionId: version.id,sourceVersionId: version.sourceVersionId,
    sourceId: material.sourceId,storageKey: version.storageKey,sha256: hash,contentType: version.contentType,maxPreviewPages: 1 };
}

/** Internal saved reading is not a publication grant. Worker callers must recheck this admission too. */
export async function readInternalDocumentPreviewOriginal(materialId: string,materialVersionId?: string): Promise<DocumentPreviewOriginal | null> {
  const material = await readMaterial(materialId);
  if (!material || material.dataset !== getActiveDataset() || material.synthetic) return null;
  const version = material.versions.find(item => item.id === (materialVersionId ?? material.currentVersionId));
  if (!version || version.contentType.split(';')[0]?.trim().toLowerCase() !== 'application/pdf') return null;
  const hash = version.storageKey?.match(/^private\/[a-f0-9]{2}\/([a-f0-9]{64})$/u)?.[1];
  if (!hash || hash !== version.rawHash || !version.storageKey) return null;
  return { materialId: material.id,materialVersionId: version.id,sourceVersionId: version.sourceVersionId,
    sourceId: material.sourceId,storageKey: version.storageKey,sha256: hash,contentType: version.contentType,maxPreviewPages: null };
}

function authorizeReader(actor: Actor): void {
  if (!actor?.id || !['admin','analyst'].includes(actor.role)) throw new Error('Требуется учетная запись сотрудника');
}

/** Existing selected bytes only; no intake, source fetch, analysis or publication. */
export async function enqueueSelectedDocumentPreview(materialId: string,materialVersionId: string,actor: Actor): Promise<{ jobId: string; created: boolean }> {
  authorizeReader(actor);
  const original = await readInternalDocumentPreviewOriginal(materialId,materialVersionId);
  if (!original) throw new Error('PDF выбранной версии недоступен для внутреннего чтения');
  return persistDocumentPreview(original,'internal');
}

/** Source ingestion only. HTTP reads never call this function or create jobs. */
export async function enqueuePublicDocumentPreview(materialId: string,sourceVersionId: string): Promise<boolean> {
  const original = await readPublicDocumentPreviewOriginal(materialId);
  if (!original || original.sourceVersionId !== sourceVersionId) return false;
  return (await persistDocumentPreview(original)).created;
}

/** Trusted ingestion queueing; HTTP readers never enqueue derivative work. */
export async function enqueueInternalDocumentPreview(materialId: string,sourceVersionId: string): Promise<boolean> {
  const original = await readInternalDocumentPreviewOriginal(materialId);
  if (!original || original.sourceVersionId !== sourceVersionId) return false;
  // Full public derivatives already contain the same immutable page images;
  // internal reads may reuse those bytes without extending any public grant.
  const published = await readPublicDocumentPreviewOriginal(materialId);
  if (published?.maxPreviewPages === null) return false;
  return (await persistDocumentPreview(original,'internal')).created;
}

/** Bounded operator preparation of an existing selected version: no source fetch or analysis. */
export async function enqueueSelectedPublicDocumentPreview(materialId: string,materialVersionId: string): Promise<{ jobId: string; created: boolean }> {
  const original = await readPublicDocumentPreviewOriginal(materialId,materialVersionId);
  if (!original) throw new Error('Публичный PDF выбранной версии недоступен');
  return persistDocumentPreview(original);
}

async function persistDocumentPreview(original: DocumentPreviewOriginal,audience?: 'internal'): Promise<{ jobId: string; created: boolean }> {
  const { materialId,sourceVersionId } = original;
  const reference: DocumentPreviewReference = { operation: 'image',purpose: 'document_preview',materialId,
    materialVersionId: original.materialVersionId,originalSha256: original.sha256,recipe: DOCUMENT_PREVIEW_RECIPE,...(audience ? { audience } : {}) };
  const job = createJobInState(emptyState(getActiveDataset()),{ kind: 'fetch',key: previewKey(reference),subject: { type: 'material',id: materialId },
    sourceId: original.sourceId,inputVersionIds: [sourceVersionId],payload: reference });
  job.result = { ...reference,status: 'pending',pageCount: null,pages: [] } satisfies DocumentPreviewManifest;
  const inserted = await getPool().query(`INSERT INTO jobs(id,dataset,kind,status,idempotency_key,subject_type,subject_id,source_id,region_id,input_version_ids,
    attempts,max_attempts,progress,stage,error,created_at,started_at,finished_at,next_run_at,cancel_requested,dependencies,cost_usd,payload)
    VALUES($1,${getActiveDatasetSql()},$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) ON CONFLICT(idempotency_key) DO NOTHING`,
  [job.id,job.kind,job.status,job.idempotencyKey,job.subject?.type,job.subject?.id,job.sourceId,job.regionId,job.inputVersionIds,
    job.attempts,job.maxAttempts,job.progress,job.stage,job.error,job.createdAt,job.startedAt,job.finishedAt,job.nextRunAt,
    job.cancelRequested,job.dependencies,job.costUsd,JSON.stringify(job)]);
  return { jobId: job.id,created: inserted.rowCount === 1 };
}

async function publicPreview(materialId: string,materialVersionId: string,audience?: 'internal'): Promise<{ job: DurableJob; manifest: DocumentPreviewManifest; maxPreviewPages: number | null } | null> {
  const original = audience ? await readInternalDocumentPreviewOriginal(materialId,materialVersionId) : await readPublicDocumentPreviewOriginal(materialId,materialVersionId);
  if (!original) return null;
  let reference: DocumentPreviewReference = { operation: 'image',purpose: 'document_preview',materialId,materialVersionId,
    originalSha256: original.sha256,recipe: DOCUMENT_PREVIEW_RECIPE,...(audience ? { audience } : {}) };
  let job = await readJob(previewId(reference));
  if (!job && audience === 'internal') {
    // Reuse an already prepared immutable public derivative under the current
    // internal admission, not under its former publication permission.
    const { audience: _audience,...publicReference } = reference;
    reference = publicReference;
    job = await readJob(previewId(reference));
  }
  if (!job || job.sourceId !== original.sourceId || job.inputVersionIds.length !== 1 || job.inputVersionIds[0] !== original.sourceVersionId) return null;
  const manifest = readDocumentPreviewManifest(job,reference);
  return manifest ? { job,manifest,maxPreviewPages: original.maxPreviewPages } : null;
}

export async function getPublicDocumentPreview(materialId: string,materialVersionId: string): Promise<PublicDocumentPreview> {
  return previewView(materialId,materialVersionId);
}

export async function getDocumentPreview(materialId: string,materialVersionId: string,actor: Actor): Promise<PublicDocumentPreview> {
  authorizeReader(actor);
  return previewView(materialId,materialVersionId,'internal');
}

async function previewView(materialId: string,materialVersionId: string,audience?: 'internal'): Promise<PublicDocumentPreview> {
  const selected = await publicPreview(materialId,materialVersionId,audience);
  if (!selected) return { status: 'unavailable',pageCount: null,pages: [] };
  const { job,manifest,maxPreviewPages } = selected;
  const pages = manifest.pages.filter(page => maxPreviewPages === null || page.pageNumber <= maxPreviewPages);
  const complete = manifest.pageCount !== null && pages.length === Math.min(manifest.pageCount,maxPreviewPages ?? manifest.pageCount);
  return { status: complete ? 'ready' : !job.cancelRequested && (job.status === 'queued' || job.status === 'running') ? 'pending' : 'unavailable',
    ...(maxPreviewPages !== null ? { limitedToPages: maxPreviewPages } : {}),
    pageCount: manifest.pageCount,pages: pages.map(page => ({ pageNumber: page.pageNumber,width: page.width,height: page.height,
      imageUrl: `/api/materials/${encodeURIComponent(materialId)}/document-pages/${encodeURIComponent(materialVersionId)}/${page.pageNumber}` })) };
}

export async function readPublicDocumentPreviewPage(materialId: string,materialVersionId: string,pageNumber: number): Promise<{ bytes: Uint8Array; mediaType: 'image/jpeg' } | null> {
  return previewPage(materialId,materialVersionId,pageNumber);
}

export async function readDocumentPreviewPage(materialId: string,materialVersionId: string,pageNumber: number,actor: Actor): Promise<{ bytes: Uint8Array; mediaType: 'image/jpeg' } | null> {
  authorizeReader(actor);
  return previewPage(materialId,materialVersionId,pageNumber,'internal');
}

async function previewPage(materialId: string,materialVersionId: string,pageNumber: number,audience?: 'internal'): Promise<{ bytes: Uint8Array; mediaType: 'image/jpeg' } | null> {
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) return null;
  const selected = await publicPreview(materialId,materialVersionId,audience);
  if (!selected || selected.maxPreviewPages !== null && pageNumber > selected.maxPreviewPages) return null;
  const page = selected?.manifest.pages.find(candidate => candidate.pageNumber === pageNumber);
  if (!page) return null;
  const bytes = await storage.get(`private/${page.sha256.slice(0,2)}/${page.sha256}`);
  if (bytes.byteLength !== page.byteLength || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9
    || createHash('sha256').update(bytes).digest('hex') !== page.sha256) {
    throw new Error('Нарушена целостность страницы предпросмотра документа');
  }
  return { bytes,mediaType: 'image/jpeg' };
}
