import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { z } from 'zod';
import { contentHashes, sha256 } from './hash.js';
import { resolvePublicAddresses, validatePublicUrl } from './http.js';
import { readMetaAdMaterial } from './meta-ad-material.js';
import { matchSourceTarget, sourceTargetFromRecord } from './entity-match.js';
import type { ConnectorContext, FetchResult, FetchedDocument, NormalizedSourceRecord, SourceAccess } from './types.js';

export const FACEBOOK_PHOTO_TYPE = 'application/vnd.saq.facebook-photo';
const id = z.string().regex(/^\d{1,30}$/u);
const setId = z.string().regex(/^[a-z]+\.\d+(?:\.-?\d+)*$/u);
const cursorSchema = z.object({ setId, nextId: id, firstId: id }).strict();
const assetUrl = z.string().url().refine(value => {
  try { const u = validatePublicUrl(value); return u.protocol === 'https:' && /(?:^|\.)fbcdn\.net$/u.test(u.hostname) && !u.port; } catch { return false; }
});
const photoSchema = z.object({ id, set_id: setId, user_id: id, caption: z.string().max(100_000),
  date: z.string().max(100).nullable(), url: assetUrl, next_photo_id: z.string().regex(/^\d{0,30}$/u),
  username: z.string().max(500).optional(), title: z.string().max(1000).optional(),
}).passthrough();
const inventorySchema = z.object({ schema: z.literal('facebook-album-1'), tool: z.literal('gallery-dl'), toolVersion: z.literal('1.32.17'),
  sourceUrl: z.string().url(), profileId: id, photos: z.array(photoSchema).min(1).max(10), nextCursor: cursorSchema.nullable(),
  complete: z.literal(false), scope: z.string(), requests: z.number().int().nonnegative().max(13) });
export type FacebookInventory = z.infer<typeof inventorySchema>;
const resultSchema = z.discriminatedUnion('status', [z.object({ status: z.literal('available'), inventory: inventorySchema }),
  z.object({ status: z.enum(['error','needs_configuration']), message: z.string().max(500) })]);

/** Only native numeric profile URLs are followed, never a name-only page match. */
export function facebookProfileId(value: string): string | undefined {
  try { const u = new URL(value); return u.protocol === 'https:' && ['facebook.com','www.facebook.com'].includes(u.hostname)
    && !u.port && !u.username && !u.password && !u.search && !u.hash ? /^\/(\d{1,30})\/?$/u.exec(u.pathname)?.[1] : undefined; } catch { return undefined; }
}
export function isFacebookAlbumUrl(value: string): boolean {
  try { const u = new URL(value); return u.origin === 'https://www.facebook.com' && !u.username && !u.password && !u.search && !u.hash && /^\/\d{1,30}\/photos$/u.test(u.pathname); } catch { return false; }
}
export function nativeMetaAdvertiserProfile(document: FetchedDocument, nativeId: string) {
  const row = readMetaAdMaterial(document, nativeId);
  const snapshot = row.snapshot && typeof row.snapshot === 'object' && !Array.isArray(row.snapshot) ? row.snapshot as Record<string, unknown> : {};
  const pageId = String(row.page_id ?? snapshot.page_id ?? '');
  const uri = row.page_profile_uri ?? snapshot.page_profile_uri;
  if (!/^\d{1,30}$/u.test(pageId) || typeof uri !== 'string') return undefined;
  const profileId = facebookProfileId(uri); if (!profileId) return undefined;
  return { pageId, profileId, profileUrl: `https://www.facebook.com/${profileId}/`, nativeAdId: nativeId,
    captureRawHash: sha256(document.body), provenance: { sourceUrl: document.url,
      locator: `json:meta-ad:${nativeId}${row.page_profile_uri === undefined ? '/snapshot' : ''}/page_profile_uri`, quote: uri },
    pageIdProvenance: { sourceUrl: document.url, locator: `json:meta-ad:${nativeId}${row.page_id === undefined ? '/snapshot' : ''}/page_id`, quote: pageId } };
}

async function acquire(url: string, options: { cursor?: unknown; limit: number; signal?: AbortSignal }): Promise<{ access: SourceAccess; inventory?: FacebookInventory }> {
  if (!isFacebookAlbumUrl(url)) throw new Error('Unsupported Facebook album URL');
  const cursor = options.cursor === undefined ? undefined : cursorSchema.parse(options.cursor);
  const checkedAt = new Date().toISOString();
  try {
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
    signal.throwIfAborted();
    const publicAddresses = Object.fromEntries(await Promise.all(['facebook.com','www.facebook.com'].map(async host => [host,(await resolvePublicAddresses(host,signal))[0]!.address])));
    const root = process.env.SAQ_ROOT_DIR || process.cwd();
    const child = spawn(process.env.HTML_PYTHON_EXECUTABLE || resolve(root,'.eve/html-venv/bin/python'),
      ['-I','-B',resolve(root,'packages/connectors/facebook_gallery.py')],{stdio:['pipe','pipe','pipe'],shell:false});
    const chunks: Buffer[] = []; let bytes = 0; let failure: Error | undefined;
    const abort = () => { failure ??= new Error('Facebook album acquisition cancelled or exceeded deadline'); child.kill('SIGKILL'); };
    signal.addEventListener('abort',abort,{once:true});
    child.stderr.resume(); child.stdin.on('error',()=>{});
    child.stdout.on('data',(chunk:Buffer)=>{ bytes += chunk.length; if(bytes>2*1024*1024){failure??=new Error('Facebook inventory exceeds2MiB');child.kill('SIGKILL');}else chunks.push(chunk); });
    child.on('error',()=>{failure??=new Error('Facebook Python runtime unavailable');});
    const closed = new Promise<void>((complete,reject)=>child.on('close',code=>failure?reject(failure):code!==0?reject(new Error('Facebook gallery wrapper failed')):complete()));
    child.stdin.end(JSON.stringify({url,cursor,limit:Math.min(10,Math.max(1,options.limit)),publicAddresses}));
    if(signal.aborted)abort();
    try { await closed; } finally { signal.removeEventListener('abort',abort); }
    const result = resultSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if(result.status!=='available')return {access:{...result,checkedAt}};
    const inventory=result.inventory;
    if(inventory.sourceUrl!==url||url!==`https://www.facebook.com/${inventory.profileId}/photos`||inventory.photos.some(p=>p.user_id!==inventory.profileId))throw new Error('Facebook inventory profile mismatch');
    return {access:{status:'available',checkedAt,message:inventory.scope},inventory};
  } catch { options.signal?.throwIfAborted(); return {access:{status:'error',checkedAt,message:'Facebook album transport failed; no complete feed asserted'}}; }
}
/** Mutable transport seam mirrors the existing connector HTTP seam, allowing offline native-response tests. */
export const facebookGallery = { acquire };

export function facebookInventoryDocuments(inventory: FacebookInventory, fetchedAt: string): FetchedDocument[] {
  const checked=inventorySchema.parse(inventory);
  if(!isFacebookAlbumUrl(checked.sourceUrl)||checked.sourceUrl!==`https://www.facebook.com/${checked.profileId}/photos`)throw new Error('Facebook inventory source mismatch');
  return checked.photos.map(photo=>{
    if(photo.user_id!==checked.profileId)throw new Error('Facebook photo owner mismatch');
    const url=`https://www.facebook.com/photo/?fbid=${photo.id}`;
    return {url,requestedUrl:checked.sourceUrl,body:Buffer.from(JSON.stringify({schema:'facebook-photo-1',tool:checked.tool,toolVersion:checked.toolVersion,
      sourceUrl:url,inventoryUrl:checked.sourceUrl,profileId:checked.profileId,photo})),contentType:FACEBOOK_PHOTO_TYPE,fetchedAt,status:200,
      headers:{'x-saq-capture-origin':'gallery-dl','x-saq-status-origin':'tool-success-not-publisher-http'}};
  });
}
const snapshotSchema=z.object({schema:z.literal('facebook-photo-1'),tool:z.literal('gallery-dl'),toolVersion:z.literal('1.32.17'),
  sourceUrl:z.string().url(),inventoryUrl:z.string().url(),profileId:id,photo:photoSchema});
export function readFacebookPhoto(document: FetchedDocument) {
  if(document.contentType.split(';')[0]!==FACEBOOK_PHOTO_TYPE||document.headers['x-saq-capture-origin']!=='gallery-dl'
    ||document.headers['x-saq-status-origin']!=='tool-success-not-publisher-http')throw new Error('Facebook photo capture origin mismatch');
  const value=snapshotSchema.parse(JSON.parse(Buffer.from(document.body).toString('utf8')));
  if(value.sourceUrl!==document.url||document.url!==`https://www.facebook.com/photo/?fbid=${value.photo.id}`
    ||value.inventoryUrl!==`https://www.facebook.com/${value.profileId}/photos`||value.photo.user_id!==value.profileId)throw new Error('Facebook photo capture identity mismatch');
  return value;
}
export function normalizeFacebookPhoto(sourceId:string,fetched:FetchResult,context?:ConnectorContext):NormalizedSourceRecord|undefined {
  const document=fetched.document;if(!document||document.contentType.split(';')[0]!==FACEBOOK_PHOTO_TYPE)return;
  const snapshot=readFacebookPhoto(document),photo=snapshot.photo,text=photo.caption;
  const target=sourceTargetFromRecord(fetched.record),rawHash=sha256(document.body),locator='tool:gallery-dl:photo';
  return {sourceId,externalId:fetched.record.externalId,url:document.url,title:`Facebook — фото ${photo.id}`,kind:'news',fetchedAt:document.fetchedAt,
    ...contentHashes(document.body,{id:photo.id,profileId:snapshot.profileId,caption:text,date:photo.date,asset:photo.url}),parserVersion:'facebook-album-photo-1',text,
    pages:text?[{number:1,text,fragments:[{text,start:0,end:text.length,locator:`${locator}/caption`}]}]:[],extractionStatus:'ready',
    dates:[],participants:[],geometries:[],provenance:[{sourceUrl:document.url,locator,quote:text}],
    imageCandidates:[{url:photo.url,placement:'article',provenance:{sourceUrl:document.url,locator:`${locator}/url:capture-sha256:${rawHash}`,quote:photo.url}}],
    ...(target?{identity:matchSourceTarget(text,target,document.url,'publication')}:{}),
    metadata:{target:target??null,facebookPhoto:{id:photo.id,profileId:snapshot.profileId,setId:photo.set_id,dateRaw:photo.date,dateTimezone:null,dateRole:'photo_tool_timestamp_not_wall_post',assetUrl:photo.url},
      textStatus:text?'available':'absent',imageStatus:'source_candidate',associationStatus:'not_inherited_from_profile',
      aiUsePermitted:context?.permissions?.aiUse===true,publicDisplayPermitted:false,publicImagesPermitted:false,fullArchive:false},
    warnings:['Album photo only. No wall post, full history, outbound links, OCR or project facts asserted. Native date retained without inventing timezone or post publication date.']};
}
