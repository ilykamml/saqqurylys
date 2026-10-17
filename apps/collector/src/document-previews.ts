import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readFile, readdir, rm, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getConfig } from '../../../packages/config/src/index.js';
import { hasPdfSignature, MAX_DOCUMENT_BYTES } from '../../../packages/connectors/src/documents.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import { DOCUMENT_PREVIEW_JPEG_QUALITY, DOCUMENT_PREVIEW_MAX_PAGE_BYTES, DOCUMENT_PREVIEW_MAX_SIDE,
  documentPreviewJobReference, documentPreviewManifestSchema, readDocumentPreviewManifest, readPublicDocumentPreviewOriginal,
  type DocumentPreviewManifest } from '../../../packages/db/src/document-previews.js';
import { setJobState } from '../../../packages/db/src/queue.js';
import { readJob } from '../../../packages/db/src/reads.js';
import { LocalStorage, storage } from '../../../packages/db/src/storage.js';

const runFile = promisify(execFile);
// Reuse the image engine's POSIX native ceilings. execv replaces Python: only one bounded child is alive.
const nativeLimits = 'import os,resource,sys\nresource.setrlimit(resource.RLIMIT_AS,(1536*1024*1024,1536*1024*1024))\nresource.setrlimit(resource.RLIMIT_CPU,(45,46))\nos.execv(sys.argv[1],sys.argv[1:])';

export function jpegPageSize(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 4 || bytes.byteLength > DOCUMENT_PREVIEW_MAX_PAGE_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8
    || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw new Error('Неполная JPEG-страница предпросмотра');
  let offset = 2;
  while (offset + 3 < bytes.byteLength) {
    if (bytes[offset++] !== 0xff) break;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.byteLength) break;
    const length = (bytes[offset]! << 8) | bytes[offset+1]!;
    if (length < 2 || offset + length > bytes.byteLength) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker) && length >= 8) {
      const height = (bytes[offset+3]! << 8) | bytes[offset+4]!;
      const width = (bytes[offset+5]! << 8) | bytes[offset+6]!;
      if (width > 0 && height > 0 && Math.max(width,height) <= DOCUMENT_PREVIEW_MAX_SIDE) return { width,height };
      break;
    }
    offset += length;
  }
  throw new Error('JPEG-страница не содержит допустимых размеров предпросмотра');
}

async function verifiedOriginal(file: FileHandle,expectedSha256: string,signal?: AbortSignal) {
  const before = await file.stat();
  if (!before.isFile() || before.size < 5 || before.size > MAX_DOCUMENT_BYTES) throw new Error('Недопустимый размер исходного PDF предпросмотра');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (position < before.size) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer,0,Math.min(buffer.byteLength,before.size-position),position);
    if (!bytesRead || position === 0 && !hasPdfSignature(buffer.subarray(0,bytesRead))) throw new Error('Исходный файл предпросмотра не является полным PDF');
    hash.update(buffer.subarray(0,bytesRead));
    position += bytesRead;
  }
  const after = await file.stat();
  if (hash.digest('hex') !== expectedSha256 || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error('Исходные байты PDF изменились или не соответствуют выбранной версии');
  }
  return after;
}

function runNativePdf(program: 'pdfinfo' | 'pdftoppm',args: string[],signal?: AbortSignal) {
  const python = process.env.IMAGE_PYTHON_EXECUTABLE || resolve(process.env.SAQ_ROOT_DIR || process.cwd(),'.eve/images-venv/bin/python');
  return runFile(python,['-I','-c',nativeLimits,`/usr/bin/${program}`,...args],
    { encoding: 'utf8',timeout: 60_000,maxBuffer: 64 * 1024,killSignal: 'SIGKILL',signal,
      env: { ...process.env,LC_ALL: 'C',OPENBLAS_NUM_THREADS: '1',OMP_NUM_THREADS: '1',MKL_NUM_THREADS: '1' } });
}

async function renderBatch(inputPath: string,directory: string,first: number,last: number,signal?: AbortSignal) {
  const prefix = join(directory,'page');
  await runNativePdf('pdftoppm',['-f',String(first),'-l',String(last),'-scale-to',String(DOCUMENT_PREVIEW_MAX_SIDE),
    '-jpeg','-jpegopt',`quality=${DOCUMENT_PREVIEW_JPEG_QUALITY},progressive=y,optimize=y`,inputPath,prefix],signal);
  const files = (await readdir(directory,{ withFileTypes: true })).flatMap(entry => {
    const number = /^page-(\d+)\.jpg$/u.exec(entry.name);
    const pageNumber = number ? Number(number[1]) : 0;
    return entry.isFile() && pageNumber >= first && pageNumber <= last
      ? [{ pageNumber,path: join(directory,entry.name) }] : [];
  }).sort((left,right) => left.pageNumber-right.pageNumber);
  if (files.length !== last-first+1 || files.some((file,index) => file.pageNumber !== first+index)) {
    throw new Error('Нативный renderer вернул неполный пакет страниц PDF');
  }
  return files;
}

export async function collectDocumentPreviewJob(job: DurableJob,signal?: AbortSignal): Promise<unknown> {
  if (getConfig().demoMode) throw new Error('Подготовка документов запрещена в DEMO_MODE');
  const reference = documentPreviewJobReference(job);
  if (!reference) throw new Error('Происхождение задания предпросмотра документа не подтверждено');
  let manifest: DocumentPreviewManifest = readDocumentPreviewManifest(job,reference)
    ?? { ...reference,status: 'pending',pageCount: null,pages: [] };
  let file: FileHandle | undefined;
  let directory: string | undefined;
  try {
    signal?.throwIfAborted();
    const original = await readPublicDocumentPreviewOriginal(reference.materialId,reference.materialVersionId);
    if (!original || original.sha256 !== reference.originalSha256 || job.sourceId !== original.sourceId
      || job.inputVersionIds.length !== 1 || job.inputVersionIds[0] !== original.sourceVersionId) {
      await setJobState(job.id,{ status: 'needs_configuration',stage: 'document_preview_admission',error: 'Публичный оригинал выбранной версии больше не доступен',result: manifest });
      return manifest;
    }
    if (job.cancelRequested || job.status === 'cancelled') return { status: 'cancelled' };
    const targetPages = (pageCount: number) => Math.min(pageCount,original.maxPreviewPages ?? pageCount);
    const intact: DocumentPreviewManifest['pages'] = [];
    for (const page of manifest.pages) {
      signal?.throwIfAborted();
      try {
        const bytes = await storage.get(`private/${page.sha256.slice(0,2)}/${page.sha256}`);
        if (bytes.byteLength === page.byteLength) { jpegPageSize(bytes);intact.push(page); }
      } catch { /* Missing or corrupt derived bytes never constitute a complete cached preview. */ }
    }
    manifest = { ...manifest,pages: intact.filter(page => original.maxPreviewPages === null || page.pageNumber <= original.maxPreviewPages),
      status: original.maxPreviewPages === null && manifest.pageCount !== null && intact.length === manifest.pageCount ? 'ready' : 'pending' };
    if (manifest.pageCount !== null && manifest.pages.length === targetPages(manifest.pageCount)) {
      if (job.status !== 'completed') await setJobState(job.id,{ status: 'completed',stage: 'document_preview_ready',progress: 100,error: null,result: manifest });
      return manifest;
    }
    await setJobState(job.id,{ status: 'running',stage: 'document_preview_render',progress: 0,error: null,result: manifest });
    if (!(storage instanceof LocalStorage)) throw new Error('Предпросмотр PDF требует настроенного неизменяемого локального архива');
    file = await open(join(storage.root,original.storageKey),constants.O_RDONLY | constants.O_NOFOLLOW);
    const snapshot = await verifiedOriginal(file,reference.originalSha256,signal);
    // pdfinfo reads the same open immutable inode. pdftoppm progress reports the batch size, not the full PDF count.
    const inputPath = `/proc/${process.pid}/fd/${file.fd}`;
    const info = await runNativePdf('pdfinfo',[inputPath],signal);
    const pageCount = Number(/^Pages:\s+(\d+)\s*$/mu.exec(info.stdout)?.[1]);
    if (!Number.isSafeInteger(pageCount) || pageCount < 1 || manifest.pageCount !== null && manifest.pageCount !== pageCount) {
      throw new Error('Полное число страниц выбранного PDF не подтверждено');
    }
    manifest.pageCount = pageCount;
    directory = await mkdtemp(join(tmpdir(),'saq-document-preview-'));
    const deadline = Date.now()+60_000;
    const known = new Set(manifest.pages.map(page => page.pageNumber));
    let first = 1;
    while (manifest.pages.length < targetPages(pageCount)) {
      signal?.throwIfAborted();
      const currentJob = await readJob(job.id);
      if (!currentJob || currentJob.cancelRequested || currentJob.status === 'cancelled') {
        await setJobState(job.id,{ status: 'cancelled',stage: 'document_preview_cancelled',result: manifest });
        return { status: 'cancelled' };
      }
      const admitted = await readPublicDocumentPreviewOriginal(reference.materialId,reference.materialVersionId);
      if (!admitted || admitted.sha256 !== reference.originalSha256) {
        await setJobState(job.id,{ status: 'needs_configuration',stage: 'document_preview_admission',error: 'Доступ к публичному оригиналу отозван',result: manifest });
        return manifest;
      }
      if (admitted.maxPreviewPages !== original.maxPreviewPages) throw new Error('Политика предпросмотра документа изменилась');
      while (known.has(first)) first++;
      let last = manifest.pages.length === 0 ? first : Math.min(first+7,targetPages(pageCount));
      for (let number = first+1; number <= last; number++) {
        if (known.has(number)) { last = number-1;break; }
      }
      const rendered = await renderBatch(inputPath,directory,first,last,signal);
      const after = await file.stat();
      if (snapshot.size !== after.size || snapshot.mtimeMs !== after.mtimeMs || snapshot.ctimeMs !== after.ctimeMs) throw new Error('Исходный PDF изменился во время предпросмотра');
      for (const page of rendered) {
        signal?.throwIfAborted();
        if ((await stat(page.path)).size > DOCUMENT_PREVIEW_MAX_PAGE_BYTES) throw new Error('Страница превышает размер лёгкого предпросмотра');
        const bytes = await readFile(page.path);
        const dimensions = jpegPageSize(bytes);
        const saved = await storage.put(bytes,'private');
        manifest.pages.push({ pageNumber: page.pageNumber,sha256: saved.hash,byteLength: saved.byteLength,...dimensions });
        known.add(page.pageNumber);
        await rm(page.path);
      }
      manifest.pages.sort((left,right) => left.pageNumber-right.pageNumber);
      manifest.status = manifest.pages.length === pageCount ? 'ready' : 'pending';
      manifest = documentPreviewManifestSchema.parse(manifest);
      const complete = manifest.pages.length === targetPages(pageCount);
      await setJobState(job.id,{ ...(complete ? { status: 'completed' as const } : {}),stage: complete ? 'document_preview_ready' : 'document_preview_render',
        progress: Math.floor(100*manifest.pages.length/targetPages(pageCount)),error: null,result: manifest });
      if (!complete && Date.now() >= deadline) {
        await setJobState(job.id,{ status: 'queued',stage: 'document_preview_pending',nextRunAt: new Date(Date.now()+15_000).toISOString(),result: manifest });
        return manifest;
      }
    }
    return manifest;
  } catch (error) {
    manifest.pages.sort((left,right) => left.pageNumber-right.pageNumber);
    manifest.status = manifest.pageCount !== null && manifest.pages.length === manifest.pageCount ? 'ready' : 'pending';
    const current = await readJob(job.id);
    await setJobState(job.id,{ status: current?.cancelRequested || current?.status === 'cancelled' ? 'cancelled' : signal?.aborted ? 'queued' : 'failed',
      stage: 'document_preview_interrupted',error: error instanceof Error ? error.message : 'Предпросмотр документа не подготовлен',result: manifest,
      ...(signal?.aborted ? { nextRunAt: new Date(Date.now()+15_000).toISOString() } : {}) });
    throw error;
  } finally { await file?.close();if (directory) await rm(directory,{ recursive: true,force: true }); }
}
