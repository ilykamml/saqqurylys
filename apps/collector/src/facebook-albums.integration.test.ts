import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { promisify } from 'node:util';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { withRiskE2e } from '../../../packages/db/src/test-support/risk-e2e-fixture.js';
import { createInternalAuthFixture } from '../../../packages/db/src/test-support/internal-auth-fixture.js';
import { facebookGallery, nativeMetaAdvertiserProfile, type FacebookInventory } from '../../../packages/connectors/src/facebook-gallery.js';
import { buildMaterialCapture } from '../../../packages/connectors/src/material-capture.js';
import type { FetchedDocument, SourceRecord } from '../../../packages/connectors/src/types.js';
import { projectTarget } from './targets.js';

const execute=promisify(execFile);
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

test('6073: native Meta advertiser -> bounded album batches -> retained original before semantics, guarded viewer and stop', {
  skip:process.env.SAQ_FACEBOOK_ALBUM_INTEGRATION!=='1',timeout:120_000,
},async t=>{
  const native=JSON.parse((await execute('.eve/html-venv/bin/python',['-I','-B','packages/connectors/facebook_gallery_test.py'],{maxBuffer:2*1024*1024})).stdout) as {
    batches:{status:string;inventory:FacebookInventory}[];requests:string[];externalHTTP:number;
  };
  assert.equal(native.externalHTTP,0);assert.equal(native.requests.length,7);
  assert.deepEqual(native.batches.flatMap(batch=>batch.inventory.photos.map(photo=>photo.id)),['101','102','103','104']);
  await withRiskE2e('facebook_album',['meta-ads','public-web-search'],async f=>{
    const {getAdapter}=await import('../../../packages/connectors/src/index.js');
    const {materialParser,enqueueMetaAdvertiserAlbum,enqueueMetaAdvertiserAlbumInState}=await import('./context.js');
    const {collectImageJob}=await import('./images.js');
    const {listMaterialFacebookPhotos,readMaterialFacebookPhoto,listAcceptedProjectImages,readImageJobOrigins,persistImageCandidateJob}=await import('../../../packages/db/src/image-repository.js');
    const {readJob}=await import('../../../packages/db/src/reads.js');
    const {emptyState}=await import('../../../packages/db/src/state.js');
    const noSemantics=t.mock.method(materialParser,'run',async()=>{throw new Error('No models allowed in album acceptance');});
    const png=await sharp({create:{width:96,height:64,channels:3,background:{r:32,g:120,b:190}}}).png().toBuffer();
    const evidenceDir='.omp/research/facebook-profile-6073';
    let externalHTTP=0;
    t.mock.method(f.SafeHttpClient.prototype,'request',async(url:string)=>{
      if(!/^https:\/\/scontent\.test\.fbcdn\.net\/photo10[1-4]\.png$/u.test(url)){externalHTTP++;throw new Error('Unrecorded external HTTP forbidden');}
      return {access:{status:'available' as const,message:'Authored image bytes, offline HTTP seam',checkedAt:'2026-10-19T00:00:00Z'},
        document:{url,requestedUrl:url,body:png,contentType:'image/png',fetchedAt:'2026-10-19T00:00:00Z',status:200,headers:{}}};
    });
    await f.mutateState(state=>{for(const source of state.sources){source.enabled=true;source.discoveryEnabled=true;source.config.automatedCollection=true;source.config.aiUse=false;source.config.publicDisplay=false;source.schedule.maxRequestsPerRun=4;}},{forceDatabase:true});
    const snapshot=async()=>{
      const ids=(await f.getPool().query<{jobs:string[];projects:string[];materials:string[]}>(`SELECT
        ARRAY(SELECT id FROM jobs) AS jobs,ARRAY(SELECT id FROM projects) AS projects,ARRAY(SELECT id FROM materials) AS materials`)).rows[0]!;
      return f.readState({jobIds:ids.jobs,projectIds:ids.projects,materialIds:ids.materials});
    };
    const accepted=await f.createResearchRequest({id:'isolated-admin',role:'admin'},{name:'Album Fixture',cityId:'oskemen'});
    await f.runCollectionJob(accepted.id);
    const jobs=(await f.getPool().query<{payload:import('../../../packages/domain/src/index.js').DurableJob}>("SELECT payload FROM jobs WHERE source_id='meta-ads' AND payload#>>'{payload,researchRequestId}'=$1",[accepted.id])).rows;
    assert.equal(jobs.length,1);
    const adId='90006073',url=`https://www.facebook.com/ads/library/?id=${adId}&country=KZ`;
    const api={ad_archive_id:adId,page_id:'987654321',page_name:'Fixture publisher',start_date:null,end_date:null,
      snapshot:{page_profile_uri:'https://www.facebook.com/123456789/',body:{text:'ЖК «Album Fixture» в Оскемене. Предлагаем квартиры.'}}};
    const document:FetchedDocument={body:Buffer.from(JSON.stringify({data:{ad_library_main:{search_results_connection:{edges:[{node:{collated_results:[api]}}]}}}})),
      url,requestedUrl:url,contentType:'application/json',fetchedAt:'2026-10-19T00:00:00Z',status:200,headers:{}};
    const record:SourceRecord={externalId:adId,url,kind:'advertisement',data:{transport:'meta-ready-collector',metaAd:{id:adId,
      page:{id:api.page_id,name:api.page_name},creatives:[{body:api.snapshot.body.text}],delivery_start_time:null,delivery_stop_time:null,api_fields:{...api.snapshot,...api}}},document};
    const meta=getAdapter('meta-ads')!;
    t.mock.method(meta,'discover',async()=>({records:[record],access:{status:'available' as const,message:'Authored native saved response',checkedAt:document.fetchedAt},coverage:{complete:false as const,description:meta.capabilities.coverage,limitations:[]}}));
    await f.runCollectionJob(jobs[0]!.payload.id);
    let state=await snapshot();
    assert.equal(state.jobs.filter(job=>job.payload.facebookAlbumProfile).length,0,'Native advertiser cannot start follow-up before relevance is accepted');
    const ad=state.materials.find(material=>material.sourceId==='meta-ads')!;
    const target=projectTarget(state.projects.find(project=>project.id===accepted.projectId)!,state.companies);
    await f.mutateState(current=>{
      current.materials.find(material=>material.id===ad.id)!.links.push({id:'accepted-relevance-fixture',
        subject:{type:'project',id:accepted.projectId},partIds:[],legalEntityId:null,basis:'Fixture accepted material relevance',
        confirmed:true,validFrom:null,validTo:null});
    },{scope:{materialIds:[ad.id],projectIds:[accepted.projectId]}});
    const normalizedAd=await meta.normalize({record,document,access:{status:'available',message:'retained native input',checkedAt:document.fetchedAt}},
      {permissions:{automatedCollection:true,aiUse:false,publicDisplay:false}});
    await enqueueMetaAdvertiserAlbum({normalized:normalizedAd,document,materialId:ad.id,sourceVersionId:ad.versions[0]!.sourceVersionId,parent:jobs[0]!.payload,target});
    state=await snapshot();
    const children=state.jobs.filter(job=>job.payload.facebookAlbumProfile);
    assert.equal(children.length,1,'Accepted material relevance enables ordinary child discovery');
    const child=children[0]!;
    assert.equal(child.payload.researchRequestId,accepted.id);
    assert.equal(child.payload.url,'https://www.facebook.com/123456789/photos');
    assert.equal((child.payload.facebookAlbumProfile as Record<string,unknown>).pageId,'987654321');
    const calls:unknown[]=[];
    const acquire=t.mock.method(facebookGallery,'acquire',async(_url:string,options:Parameters<typeof facebookGallery.acquire>[1])=>{
      calls.push(options.cursor);
      const batch=native.batches[options.cursor?1:0]!;
      return {access:{status:'available' as const,checkedAt:'2026-10-19T00:00:00Z',message:batch.inventory.scope},inventory:batch.inventory};
    });
    await f.runCollectionJob(child.id);
    state=await snapshot();
    const continuation=state.jobs.find(job=>job.kind==='discovery'&&job.payload.facebookAlbumProfile&&job.id!==child.id)!;
    assert.ok(continuation);assert.ok(continuation.payload.cursor);
    await f.runCollectionJob(continuation.id);
    state=await snapshot();
    const fetches=state.jobs.filter(job=>job.kind==='fetch'&&job.sourceId==='public-web-search'&&job.payload.record);
    assert.equal(fetches.length,4,'Both native bounded pages retained without tail loss');
    assert.deepEqual(calls,[undefined,native.batches[0]!.inventory.nextCursor]);
    assert.equal(state.jobs.filter(job=>job.payload.facebookAlbumProfile&&job.kind==='discovery').length,2);
    const checkpoint=Reflect.get(state.sources.find(source=>source.id==='public-web-search')!.config.discoveryCursors as object,`project:${accepted.projectId}:facebook:${child.payload.url}`) as string;
    assert.equal(JSON.parse(Buffer.from(checkpoint.slice('facebook-album-1.'.length),'base64url').toString()).nativeCursor.nextId,'105','Budget stops after batch two but retains its unconsumed native tail');
    for(const job of fetches)await f.runCollectionJob(job.id);
    state=await snapshot();
    const photos=state.materials.filter(material=>material.sourceId==='public-web-search'&&material.versions.some(v=>v.metadata?.facebookPhoto));
    assert.equal(photos.length,4);
    for(const photo of photos){
      const version=photo.versions.find(version=>version.id===photo.currentVersionId)!;
      assert.equal(version.extractionStatus,'ready');assert.equal(version.metadata?.textStatus,'absent');
      assert.equal(photo.links.some(link=>link.confirmed&&link.subject.id===accepted.projectId),false);
      const raw=await f.storage.get(state.sourceVersions.find(v=>v.id===version.sourceVersionId)!.storageKey!);
      const capture=await buildMaterialCapture({document:{body:raw,url:photo.url!,requestedUrl:photo.url!,contentType:version.contentType,fetchedAt:version.fetchedAt,status:200,
        headers:{'x-saq-capture-origin':'gallery-dl','x-saq-status-origin':'tool-success-not-publisher-http'}}});
      assert.equal(capture.text,'');assert.equal(capture.images.length,1);assert.equal(capture.completeness.text,'unavailable');
      assert.equal((version.metadata?.facebookPhoto as Record<string,unknown>).dateTimezone,null);
    }
    const imageJobs=state.jobs.filter(job=>job.payload.nativeFacebookPhoto===true);
    assert.equal(imageJobs.length,4);
    for(const job of imageJobs)await collectImageJob(job);
    const actor={id:'isolated-admin',role:'admin' as const};
    const photo=photos[0]!,version=photo.versions.find(v=>v.id===photo.currentVersionId)!;
    const images=await listMaterialFacebookPhotos(actor,photo.id,version.id);
    assert.equal(images.length,1,'Original accessible before any identity/semantic/vision result');
    const original=await readMaterialFacebookPhoto(actor,photo.id,version.id,images[0]!.imageId);
    assert.ok(original);assert.equal(digest(original.bytes),digest(png));
    assert.equal(await readMaterialFacebookPhoto(actor,photo.id,photos[1]!.currentVersionId,images[0]!.imageId),null);
    assert.equal(await readMaterialFacebookPhoto(actor,photo.id,version.id,'image-'+'f'.repeat(64)),null);
    assert.equal((await listAcceptedProjectImages(accepted.projectId)).total,0,'Private native original is not gallery admission');
    assert.equal(noSemantics.mock.calls.length,0);assert.equal(externalHTTP,0);
    assert.equal(await readMaterialFacebookPhoto(actor,photos[1]!.id,version.id,images[0]!.imageId),null);

    // One native photo can retain its sourceVersion while a navigation-only field changes its exact capture.
    const photoFetch=fetches.find(job=>(job.payload.record as SourceRecord).url===photo.url)!;
    const photoRecord=photoFetch.payload.record as SourceRecord;
    const baselineRaw=await f.storage.get(version.storageKey!);
    const baselineDocument:FetchedDocument={body:baselineRaw,url:photo.url!,requestedUrl:JSON.parse(Buffer.from(baselineRaw).toString()).inventoryUrl,
      contentType:version.contentType,fetchedAt:version.fetchedAt,status:200,
      headers:{'x-saq-capture-origin':'gallery-dl','x-saq-status-origin':'tool-success-not-publisher-http'}};
    const photoContext={permissions:{automatedCollection:true,aiUse:false,publicDisplay:false},settings:{target:child.payload.target}};
    const baselineNormalized=await getAdapter('public-web-search').normalize({record:photoRecord,document:baselineDocument,
      access:{status:'available',message:'Existing authored native capture',checkedAt:version.fetchedAt}},photoContext);
    const secondProject=await f.createResearchRequest(actor,{name:'Second album candidate',cityId:'oskemen'});
    const firstImage=imageJobs.find(job=>job.payload.sourceVersionId===version.sourceVersionId)!;
    const firstOrigin=(await readImageJobOrigins(firstImage.id))[0]!;
    const secondImage=f.queue.createJobInState(emptyState('production'),{kind:'fetch',key:`second-photo-origin-${photo.id}`,
      subject:{type:'project',id:secondProject.projectId},sourceId:firstImage.sourceId,regionId:firstImage.regionId,
      inputVersionIds:firstImage.inputVersionIds,payload:{...firstImage.payload,projectId:secondProject.projectId,researchRequestId:secondProject.id}});
    assert.equal(await persistImageCandidateJob({job:secondImage,projectId:secondProject.projectId,sourceVersionId:version.sourceVersionId,
      sourceUrl:photo.url!,candidates:baselineNormalized.imageCandidates!,identityStatus:firstOrigin.identityStatus,
      nativeProjectGallery:firstOrigin.nativeProjectGallery,aiUsePermitted:firstOrigin.aiUsePermitted,
      publicDisplayPermitted:false,observedAt:baselineDocument.fetchedAt}),true);
    await collectImageJob(secondImage);

    const changedNative=JSON.parse(Buffer.from(baselineRaw).toString());changedNative.photo.next_photo_id='99906073';
    const changedDocument={...baselineDocument,body:Buffer.from(JSON.stringify(changedNative)),fetchedAt:'2026-10-19T00:01:00Z'};
    const changedNormalized=await getAdapter('public-web-search').normalize({record:photoRecord,document:changedDocument,
      access:{status:'available',message:'Only native next-photo pointer changed',checkedAt:changedDocument.fetchedAt}},photoContext);
    assert.equal(changedNormalized.significantHash,baselineNormalized.significantHash);
    assert.notEqual(changedNormalized.rawHash,baselineNormalized.rawHash);
    const changedStored=await f.storage.put(changedDocument.body,'private');
    const recapture=await f.mutateState(current=>f.queue.createJobInState(current,{kind:'fetch',key:`photo-next-pointer-${photo.id}`,
      subject:photoFetch.subject,sourceId:photoFetch.sourceId,regionId:photoFetch.regionId,payload:{...photoFetch.payload,
        discoveryDocument:{...(photoFetch.payload.discoveryDocument as object),storageKey:changedStored.key,fetchedAt:changedDocument.fetchedAt}}}),
      {scope:{jobIds:[accepted.id],projectIds:[accepted.projectId]}});
    await f.runCollectionJob(recapture.id);
    const revisedState=await snapshot(),revisedMaterial=revisedState.materials.find(material=>material.id===photo.id)!;
    const revisedVersion=revisedMaterial.versions.find(item=>item.id===revisedMaterial.currentVersionId)!;
    const retainedSourceVersion=revisedState.sourceVersions.find(item=>item.id===version.sourceVersionId)!;
    assert.equal(revisedVersion.sourceVersionId,version.sourceVersionId,'Unchanged significance reuses the immutable sourceVersion');
    assert.notEqual(revisedVersion.id,version.id);assert.equal(revisedVersion.rawHash,changedNormalized.rawHash);
    assert.equal(retainedSourceVersion.storageKey,version.storageKey);assert.equal(revisedVersion.storageKey,changedStored.key);
    assert.notEqual(revisedVersion.storageKey,retainedSourceVersion.storageKey);
    const originRows=await f.getPool().query<{id:string;project_id:string}>(`SELECT id,project_id FROM image_origins
      WHERE source_version_id=$1 AND asset_id=$2 ORDER BY id`,[version.sourceVersionId,images[0]!.imageId]);
    assert.equal(new Set(originRows.rows.map(row=>row.project_id)).size,2,'Two real candidate projects retain their own origins');
    const revisedImages=await listMaterialFacebookPhotos(actor,photo.id,revisedVersion.id);
    const revisedOriginal=await readMaterialFacebookPhoto(actor,photo.id,revisedVersion.id,images[0]!.imageId);
    const deduplicated=await listMaterialFacebookPhotos(actor,photo.id,version.id);
    const originalAfterDuplication=await readMaterialFacebookPhoto(actor,photo.id,version.id,images[0]!.imageId);
    const photoReview={sameSignificantHash:true,sourceVersionReused:true,rawHashChanged:true,
      sourceCaptureKey:retainedSourceVersion.storageKey,materialCaptureKey:revisedVersion.storageKey,
      revisedImageCount:revisedImages.length,revisedOriginalSHA256:revisedOriginal?digest(revisedOriginal.bytes):null,
      oldVersionImageCount:deduplicated.length,oldVersionUniqueImageIds:new Set(deduplicated.map(image=>image.imageId)).size,
      oldVersionOriginalSHA256:originalAfterDuplication?digest(originalAfterDuplication.bytes):null,
      originCount:originRows.rows.length,originProjectCount:new Set(originRows.rows.map(row=>row.project_id)).size};
    await mkdir(evidenceDir,{recursive:true});
    const reviewPhase=process.env.SAQ_FACEBOOK_REVIEW_PHASE==='before'?'before':'after';
    await writeFile(`${evidenceDir}/album-review-${reviewPhase}.json`,JSON.stringify(photoReview,null,2),{mode:0o600});
    assert.equal(revisedImages.length,1,'Exact material-version capture remains readable after navigation-only raw changes');
    assert.equal(photoReview.revisedOriginalSHA256,digest(png));
    assert.equal(deduplicated.length,1,'Validated origins sharing an emitted imageId produce one URL/React key');
    assert.equal(photoReview.oldVersionOriginalSHA256,digest(png));
    assert.deepEqual((await f.getPool().query<{id:string;project_id:string}>(`SELECT id,project_id FROM image_origins
      WHERE source_version_id=$1 AND asset_id=$2 ORDER BY id`,[version.sourceVersionId,images[0]!.imageId])).rows,originRows.rows,'Reading/deduplicating never deletes origin history');

    const profile=nativeMetaAdvertiserProfile(document,adId)!;
    const seed={parent:jobs[0]!.payload,target:child.payload.target as import('../../../packages/connectors/src/types.js').SourceTarget,
      materialId:ad.id,sourceVersionId:ad.versions[0]!.sourceVersionId,profile};
    assert.equal(enqueueMetaAdvertiserAlbumInState(state,seed)?.id,child.id,'Per-root/profile idempotency');
    await enqueueMetaAdvertiserAlbum({normalized:normalizedAd,document,materialId:seed.materialId,sourceVersionId:seed.sourceVersionId,parent:seed.parent,target:{companyId:'fixture-company',developerNames:['Fixture publisher']}});
    assert.equal((await snapshot()).jobs.filter(job=>job.kind==='discovery'&&job.payload.facebookAlbumProfile).length,2,'Company-only source task reuses root project as candidate, not a second invented project/company association');
    const cancelled=structuredClone(state);cancelled.jobs.find(job=>job.id===accepted.id)!.cancelRequested=true;
    assert.equal(enqueueMetaAdvertiserAlbumInState(cancelled,seed),undefined);
    const archived=structuredClone(state);archived.projects.find(project=>project.id===accepted.projectId)!.archivedAt=new Date().toISOString();
    assert.equal(enqueueMetaAdvertiserAlbumInState(archived,seed),undefined);
    const replayTarget=child.payload.target as import('../../../packages/connectors/src/types.js').SourceTarget;
    const foreignCursor=await getAdapter('public-web-search')!.discover({url:String(child.payload.url),target:{...replayTarget,projectId:'other-project'},cursor:String(continuation.payload.cursor)},
      {permissions:{automatedCollection:true,aiUse:false,publicDisplay:false}});
    assert.equal(foreignCursor.access.status,'error');assert.equal(foreignCursor.records.length,0);assert.match(foreignCursor.access.message,/another source\/target/u);

    // The real MaterialPage and GET handler use real isolated auth. Only Next's request-context adapter is supplied by this HTTP fixture.
    const headersKey=Symbol.for('saq.facebook.album.fixture.headers');
    const hook=registerHooks({resolve(specifier,context,next){
      if(specifier==='next/headers')return {url:'data:text/javascript,export async function headers(){return globalThis[Symbol.for("saq.facebook.album.fixture.headers")]}',shortCircuit:true};
      return next(specifier,specifier==='server-only'?{...context,conditions:[...context.conditions,'react-server']}:context);
    }});
    const {GET}=await import('../../web/app/api/materials/[id]/facebook-photos/[versionId]/[imageId]/route.js');
    const {default:MaterialPage}=await import('../../web/app/materials/[id]/page.js');
    const {readRequestSession}=await import('../../web/lib/auth.js');
    const {AppRouterContext}=await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
    const {PathnameContext,SearchParamsContext}=await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js');
    const navigationNotExercised=()=>{throw new Error('Navigation is outside this server-rendered original-image scenario');};
    const router={back:navigationNotExercised,forward:navigationNotExercised,refresh:navigationNotExercised,push:navigationNotExercised,replace:navigationNotExercised,prefetch:navigationNotExercised,bfcacheId:'album-viewer-fixture'};
    const previousReact=Object.getOwnPropertyDescriptor(globalThis,'React');Object.defineProperty(globalThis,'React',{configurable:true,writable:true,value:React});
    let serverFailure:unknown;
    const server=createServer(async(incoming,outgoing)=>{try{
      const headers=new Headers();for(const [key,value]of Object.entries(incoming.headers))if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(', '):value);
      const request=new Request(`http://${incoming.headers.host}${incoming.url}`,{headers});
      const match=/^\/api\/materials\/([^/]+)\/facebook-photos\/([^/]+)\/([^/]+)$/u.exec(new URL(request.url).pathname);
      let response:Response;
      if(match)response=await GET(request,{params:Promise.resolve({id:match[1]!,versionId:match[2]!,imageId:match[3]!})});
      else if(new URL(request.url).pathname===`/materials/${photo.id}`){
        if(!await readRequestSession(request))response=new Response('Unauthorized',{status:401});
        else{
          Reflect.set(globalThis,headersKey,headers);
          const component=await MaterialPage({params:Promise.resolve({id:photo.id}),searchParams:Promise.resolve({lang:'ru'})});
          const rendered=React.createElement(AppRouterContext.Provider,{value:router},React.createElement(PathnameContext.Provider,{value:`/materials/${photo.id}`},
            React.createElement(SearchParamsContext.Provider,{value:new URLSearchParams()},component)));
          response=new Response('<!doctype html>'+renderToStaticMarkup(rendered),{headers:{'Content-Type':'text/html; charset=utf-8'}});
        }
      }else response=new Response('Not found',{status:404});
      outgoing.writeHead(response.status,Object.fromEntries(response.headers));outgoing.end(Buffer.from(await response.arrayBuffer()));
    }catch(error){serverFailure=error;outgoing.writeHead(500);outgoing.end('Fixture failed');}});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');
    const origin=`http://localhost:${address.port}`;
    const auth=createInternalAuthFixture(process.env.STORAGE_DIR!,{origin,publicOrigin:`http://127.0.0.1:${address.port}`});
    const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
    try{
      const guest=await fetch(origin+images[0]!.imageUrl);assert.equal(guest.status,401);
      const ok=await fetch(origin+images[0]!.imageUrl,{headers:{cookie:auth.cookie}});assert.equal(ok.status,200);assert.equal(digest(new Uint8Array(await ok.arrayBuffer())),digest(png));
      const wrong=await GET(new Request(origin+images[0]!.imageUrl,{headers:{host:`localhost:${address.port}`,cookie:auth.cookie}}),
        {params:Promise.resolve({id:photo.id,versionId:photos[1]!.currentVersionId,imageId:images[0]!.imageId})});assert.equal(wrong.status,404);
      const page=await browser.newPage();await page.context().addCookies([{name:'saq_session',value:auth.cookie.split('=')[1]!,url:origin}]);
      await page.route('**/*',route=>new URL(route.request().url()).hostname==='localhost'?route.continue():route.abort());
      const response=await page.goto(`${origin}/materials/${photo.id}`,{waitUntil:'networkidle'});assert.equal(response?.status(),200,String(serverFailure));
      const image=page.locator('section[aria-label="Оригинал фотоальбома Facebook"] img');await image.scrollIntoViewIfNeeded();
      assert.equal(await image.evaluate(node=>node instanceof HTMLImageElement&&node.complete&&node.naturalWidth===96),true);
      await mkdir(evidenceDir,{recursive:true});
      await writeFile(`${evidenceDir}/album-viewer.html`,(await page.content()).replaceAll(auth.csrf,'[REDACTED_CSRF]'),{mode:0o600});await page.screenshot({path:`${evidenceDir}/album-viewer.png`,fullPage:true});
      await page.close();assert.equal(serverFailure,undefined);
    }finally{await browser.close();auth.cleanup();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));hook.deregister();Reflect.deleteProperty(globalThis,headersKey);if(previousReact)Object.defineProperty(globalThis,'React',previousReact);else Reflect.deleteProperty(globalThis,'React');}
    acquire.mock.restore();
    // Stop arriving while a native page is in flight must prevent its fetch/continuation children.
    const race=await f.createResearchRequest(actor,{name:'Album Fixture',cityId:'oskemen'});
    await f.runCollectionJob(race.id);
    let raceState=await snapshot();
    const raceSource=raceState.jobs.find(job=>job.sourceId==='meta-ads'&&job.payload.researchRequestId===race.id)!;
    await f.runCollectionJob(raceSource.id);
    await f.mutateState(current=>{
      current.materials.find(material=>material.id===ad.id)!.links.push({id:'race-accepted-relevance-fixture',
        subject:{type:'project',id:race.projectId},partIds:[],legalEntityId:null,basis:'Fixture accepted material relevance',
        confirmed:true,validFrom:null,validTo:null});
    },{scope:{materialIds:[ad.id],projectIds:[race.projectId]}});
    const raceTarget=projectTarget(raceState.projects.find(project=>project.id===race.projectId)!,raceState.companies);
    await enqueueMetaAdvertiserAlbum({normalized:normalizedAd,document,materialId:ad.id,sourceVersionId:ad.versions[0]!.sourceVersionId,parent:raceSource,target:raceTarget});
    raceState=await snapshot();
    const raceAlbum=raceState.jobs.find(job=>job.payload.facebookAlbumProfile&&job.payload.researchRequestId===race.id)!;
    assert.ok(raceAlbum);
    t.mock.method(facebookGallery,'acquire',async()=>{
      await f.mutateState(current=>{current.jobs.find(job=>job.id===race.id)!.cancelRequested=true;},{scope:{jobIds:[race.id]}});
      return {access:{status:'available' as const,checkedAt:document.fetchedAt,message:'Page completed after operator stop'},inventory:native.batches[0]!.inventory};
    });
    await assert.rejects(f.runCollectionJob(raceAlbum.id),/остановлено оператором/u);
    raceState=await snapshot();
    assert.equal(raceState.jobs.some(job=>job.payload.discoveryJobId===raceAlbum.id),false,'No fetch or continuation scheduled after stop under lock');
    assert.equal((await readJob(accepted.id))?.cancelRequested,false,'Independent earlier request untouched');
    await writeFile(`${evidenceDir}/album-smoke.json`,JSON.stringify({status:'passed',scope:'authored native HTML through installed gallery-dl + actual connector/SQL/queue/MaterialPage/guardedGET; not live collection',nativeToolRequests:native.requests,
      batches:[2,2],materials:photos.length,originalByteSHA256:digest(png),viewerImageDecoded:true,guestStatus:401,wrongVersionStatus:404,foreignOriginDenied:true,galleryCount:0,
      photoReview,stopDuringAcquisitionBlockedChildren:true,otherRequestUntouched:true,paidModels:0,externalHTTP:0,workingDatabaseWrites:0,runtimeChanges:0,finActions:0},null,2),{mode:0o600});
  });
});
