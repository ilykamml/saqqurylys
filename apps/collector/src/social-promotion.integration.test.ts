import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import { createDemoData, createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { publicWebSearchAdapter } from '../../../packages/connectors/src/adapters/public-web.js';
import type { ConnectorContext, FetchedDocument } from '../../../packages/connectors/src/types.js';
import type { PageReviewInput } from '../../../packages/connectors/src/page-review.js';
import { INSTAGRAM_POST_TYPE } from '../../../packages/analysis-contracts/src/structured-facts.js';
import { PAGE_REVIEW_MODEL, unavailablePageReview } from '../../analysis/src/page-review-contracts.js';

const execute = promisify(execFile);

test('source-backed organic promotion persists and replays the same kind without granting ownership from a candidate', {
  skip: process.env.SAQ_SOCIAL_PROMOTION_INTEGRATION !== '1', timeout: 120_000,
}, async () => {
  const environment = { ...process.env };
  const name = `saq_promotion_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-promotion-'));
  const redisName = `saq-promotion-${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let created = false, redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); created = true;
    const url = new URL(requireDatabaseUrl()); url.pathname = `/${name}`;
    Object.assign(process.env, { DATABASE_URL: url.href, DEMO_MODE: 'false', STORAGE_DIR: directory });
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/); process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const { closeDatabase: close } = await import('../../../packages/db/src/client.js'); closeDatabase = close;
    const { closeQueues: closeQueueConnections } = await import('../../../packages/db/src/queue.js'); closeQueues = closeQueueConnections;
    const { mutateState, readState } = await import('../../../packages/db/src/state.js');
    const { createJobInState } = await import('../../../packages/db/src/queue.js');
    const { analysisRepository } = await import('../../../packages/db/src/analysis-repository.js');
    const { currentSocialProfilePromotion, ingestSourceRecord, readArchivedMaterialReview } = await import('../../../packages/db/src/ingest.js');
    const { deriveSelectedOfferFactors } = await import('../../../packages/db/src/offer-facts.js');
    const { validateSocialProfilePromotion } = await import('../../../packages/connectors/src/page-review.js');
    const { getMaterial } = await import('../../../packages/db/src/service.js');
    const { loadTargetWebPresence } = await import('../../../packages/db/src/web-presence.js');
    // These DB-backed collector helpers load only after the isolated test database is configured.
    const { processCollectedMaterial, enqueueConfirmedInstagramProfile, confirmedInstagramProfileJobAllowed,
      enqueueInstagramProfileCandidate, instagramProfileCandidateJobAllowed } = await import('./context.js');
    await migrate();
    const project = { ...structuredClone(createDemoData().projects[0]!), id: 'promotion-project', name: 'Лунный Берег', formerNames: [],
      city: 'Оскемен', cityId: 'oskemen', regionId: 'oskemen', address: 'ул. Абая, 10', materialIds: [] as string[], participants: [],
      companyId: null, dataset: 'production' as const, synthetic: false, geometries: [], parts: [], timeline: [], bases: [], deadlines: [],
      risk: null, sourceUrls: [], point: null, cadastralNumbers: [], redirectedTo: null, stage: 'construction' as const,
      identityStatus: 'confirmed' as const,
      report: { status: 'missing' as const, report: null, history: [], lastError: null } };
    const unrelatedProject = { ...structuredClone(project), id: 'unrelated-project', name: 'Солнечный Парк',
      address: 'ул. Независимости, 1', materialIds: [] as string[] };
    const source = createSources().find(item => item.id === 'public-web-search')!;
    source.config = { ...source.config, automatedCollection: true, aiUse: true, publicDisplay: false, confirmedDomains: ['builder.example.org'] };
    source.discoveryEnabled = true;
    await mutateState(state => { state.regions.push(...createRegions()); state.sources.push(source); state.projects.push(project, unrelatedProject); }, { forceDatabase: true });
    const target = { projectId: project.id, projectName: project.name, city: project.city, address: project.address };
    const unrelatedTarget = { projectId: unrelatedProject.id, projectName: unrelatedProject.name,
      city: unrelatedProject.city, address: unrelatedProject.address };
    const ownText = `ЖК «${project.name}» в Оскемене, ${project.address}. Ход строительства: комплекс строится, во дворе завершаются работы, доступны современные квартиры для вашей семьи.`;
    const context: ConnectorContext = { permissions: { automatedCollection: true, aiUse: true, publicDisplay: false },
      confirmedDomains: ['builder.example.org'], extractMaterial: async (input: PageReviewInput) => {
        const { capture } = input;
        const review = unavailablePageReview(input, 'Recorded offline semantics');
        review.status = 'reviewed'; review.reason = null; review.modelObserved = PAGE_REVIEW_MODEL;
        review.material.kind = capture.origin.contentType === INSTAGRAM_POST_TYPE ? 'social_media_post' : 'news';
        review.coverage.blocks = capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null }));
        const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(project.name)) ?? capture.blocks[0]!;
        const quote = capture.text.slice(block.start, block.end);
        const proof = { kind: 'block' as const, index: block.index, start: 0, end: quote.length, quote };
        if (capture.text.includes(project.name)) review.entities = [{ index: 0, kind: 'project', name: project.name, city: project.city, address: project.address, identifiers: [], evidence: [proof] }];
        review.contentGroups = [{ label: 'Основное содержание', role: capture.origin.contentType === INSTAGRAM_POST_TYPE ? 'основное содержание' : 'main', blockIndices: [block.index] }];
        if (capture.origin.contentType === INSTAGRAM_POST_TYPE) review.statements = [{ index: 0, kind: 'status',
          text: `ЖК «${project.name}» строится, во дворе завершаются работы.`,
          subjectEntityIndices: [0], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [], evidence: [proof] }];
        return review;
      } };
    const website: FetchedDocument = { body: Buffer.from(`<main><p>${ownText}</p><a href="https://www.instagram.com/trustedbuilder/">Instagram</a></main>`),
      url: 'https://builder.example.org/project', requestedUrl: 'https://builder.example.org/project', contentType: 'text/html',
      fetchedAt: '2026-10-19T07:00:00Z', status: 200, headers: {} };
    const siteNormalized = await publicWebSearchAdapter.normalize({ document: website, record: { externalId: website.url, url: website.url, data: { target } },
      access: { status: 'available', message: 'Offline first-party website', checkedAt: website.fetchedAt } }, context);
    const site = await processCollectedMaterial({ source, context, normalized: siteNormalized, document: website, target,
      persist: normalized => ingestSourceRecord({ normalized, document: website, target }) });
    assert.equal((await loadTargetWebPresence(target)).socialProfileSources?.[0]?.sourceVersionId, site.saved.sourceVersionId);
    const savePost = async (id: string, username = 'trustedbuilder', unavailableCapture = false) => {
      const postUrl = `https://www.instagram.com/reel/${id}/`;
      const document: FetchedDocument = { ...website, url: postUrl, requestedUrl: postUrl, contentType: INSTAGRAM_POST_TYPE,
        headers: { 'x-saq-capture-origin': 'yt-dlp', 'x-saq-status-origin': 'tool-success-not-publisher-http' },
        body: Buffer.from(JSON.stringify({ schema: 'instagram-post-1', tool: 'yt-dlp', toolVersion: '2026.8.19', sourceUrl: postUrl,
          id, title: 'Native retained project post', caption: ownText, channel: username, uploader: username, uploaderId: username,
          timestamp: 1792393200, cover: { url: 'https://cdn.example.org/post.jpg', width: 1080, height: 1920 } })) };
      const normalized = await publicWebSearchAdapter.normalize({ document, record: { externalId: id, url: postUrl, data: { target } },
        access: { status: 'available', message: 'Offline native post', checkedAt: document.fetchedAt } }, context);
      // Neither an arbitrary queued candidate nor a supplied proof grants publisher ownership.
      normalized.metadata.linkedSocialProfile = { url: `https://instagram.com/${username}`, status: 'linked_candidate' };
      normalized.metadata.socialPromotionProof = { version: 1, profileUrl: `https://instagram.com/${username}` };
      return processCollectedMaterial({ source, context, normalized, ...(unavailableCapture ? {} : { document }), target,
        persist: value => ingestSourceRecord({ normalized: value, ...(unavailableCapture ? {} : { document }), target }) });
    };
    const saveProfileNativePost = async (username: string, id: string, profileText = ownText, linkedId = id) => {
      const profileUrl = `https://www.instagram.com/${username}/`;
      const nativePostUrl = `https://www.instagram.com/${username}/reel/${linkedId}/`;
      const profileDocument: FetchedDocument = { ...website, url: profileUrl, requestedUrl: profileUrl,
        body: Buffer.from(`<main><p>${profileText}</p><a href="${nativePostUrl}">Ход строительства проекта</a></main>`) };
      const profileNormalized = await publicWebSearchAdapter.normalize({ document: profileDocument,
        record: { externalId: profileUrl, url: profileUrl, data: { target } },
        access: { status: 'available', message: 'Offline retained Instagram profile', checkedAt: profileDocument.fetchedAt } }, context);
      const profile = await processCollectedMaterial({ source, context, normalized: profileNormalized, document: profileDocument, target,
        persist: normalized => ingestSourceRecord({ normalized, document: profileDocument, target }) });
      const profileState = await readState({ materialIds: [profile.saved.materialId] });
      const savedProfile = profileState.materials.find(item => item.id === profile.saved.materialId)!;
      const profileVersion = savedProfile.versions.find(item => item.id === savedProfile.currentVersionId)!;
      const retainedProfile = await readArchivedMaterialReview(profileVersion.metadata!.pageReview);
      const capturedLink = retainedProfile.capture.links.find(link => link.resolvedUrl === nativePostUrl);
      assert.ok(capturedLink?.fetchAllowed, 'The native post candidate comes from the current retained profile capture');

      const postUrl = `https://www.instagram.com/reel/${id}/`;
      const document: FetchedDocument = { ...website, url: postUrl, requestedUrl: postUrl, contentType: INSTAGRAM_POST_TYPE,
        headers: { 'x-saq-capture-origin': 'yt-dlp', 'x-saq-status-origin': 'tool-success-not-publisher-http' },
        body: Buffer.from(JSON.stringify({ schema: 'instagram-post-1', tool: 'yt-dlp', toolVersion: '2026.8.19', sourceUrl: postUrl,
          id, title: 'Native retained project post', caption: ownText, channel: username, uploader: username, uploaderId: username,
          timestamp: 1792393200, cover: { url: 'https://cdn.example.org/post.jpg', width: 1080, height: 1920 } })) };
      const normalized = await publicWebSearchAdapter.normalize({ document,
        record: { externalId: id, url: postUrl, data: { target } },
        access: { status: 'available', message: 'Offline native post', checkedAt: document.fetchedAt } }, context);
      normalized.metadata.discoveredOn = profileUrl;
      normalized.metadata.linkRelation = 'instagram_post';
      normalized.metadata.profileInventory = { sourceUrl: profileUrl, rawHash: profileNormalized.rawHash,
        complete: false, pagination: 'not_acquired', stories: 'not_acquired' };
      normalized.metadata.linkLocator = capturedLink.locator;
      normalized.metadata.linkText = capturedLink.text;
      delete normalized.metadata.socialPromotionProof;
      const post = await processCollectedMaterial({ source, context, normalized, document, target,
        persist: value => ingestSourceRecord({ normalized: value, document, target }) });
      return { profile, profileUrl, profileDocument, profileNormalized, retainedProfile, post, postDocument: document, postNormalized: normalized };
    };
    const assertConstructionFactor = async (materialId: string, sourceVersionId: string) => {
      const state = await readState({ materialIds: [materialId] });
      const material = state.materials.find(item => item.id === materialId)!;
      const version = material.versions.find(item => item.sourceVersionId === sourceVersionId)!;
      const archive = await readArchivedMaterialReview(version.metadata!.pageReview);
      const context = await analysisRepository.readAnalysisContext({ type: 'project', id: project.id }, [sourceVersionId]);
      const proofState = await readState({ subjects: [{ type: 'project', id: project.id }], expandSubjects: true });
      const profilePromotion = await currentSocialProfilePromotion(proofState, material, version, { metadata: version.metadata! },
        archive.capture, archive.review, target);
      const factor = context.riskFacts.find(candidate => candidate.factor === 'R3'
        && candidate.evidence.some(citation => citation.sourceVersionId === sourceVersionId));
      assert.ok(factor, 'A selected source-backed profile promotion and archived construction statement produce R3');
      const evidence = factor.evidence[0]!;
      const fragment = version.fragments.find(item => item.id === evidence.evidenceId)!;
      assert.equal(fragment.text.slice(evidence.start, evidence.end), evidence.quote);
      assert.ok(archive.capture.text.includes(evidence.quote), 'R3 evidence is an exact quote from the retained post capture');
      if (profilePromotion) {
        const crossProjectPromotion = structuredClone(profilePromotion);
        crossProjectPromotion.scope.projectId = unrelatedProject.id;
        crossProjectPromotion.profile.identityProof.subjectId = unrelatedProject.id;
        crossProjectPromotion.profile.confirmedProjectLink.subjectId = unrelatedProject.id;
        assert.equal(validateSocialProfilePromotion(archive.review, crossProjectPromotion), true,
          'The profile-proof validator accepts its own internally consistent scope; the selected ad consumer must bind that scope');
        const materialContext = await analysisRepository.readAnalysisContext({ type: 'material', id: materialId }, [sourceVersionId]);
        const selectedSource = materialContext.sourceVersions.find(item => item.id === sourceVersionId && item.materialId === materialId);
        assert.ok(selectedSource, 'Material analysis context selects the exact persisted source');
        const selectedOffer = { selected: [{ material, version, source: selectedSource,
          socialReview: { capture: archive.capture, review: archive.review }, socialProfilePromotion: profilePromotion }],
          projects: proofState.projects, evidence: materialContext.evidence, sourceFacts: materialContext.sourceFacts ?? [],
          readingContexts: materialContext.readingContexts ?? [] };
        const selectedOfferFactors = deriveSelectedOfferFactors(selectedOffer);
        assert.ok(selectedOfferFactors.some(item => item.factor === 'R3'),
          'The current project profile proof and retained construction statement must produce R3 in the selected offer consumer');
        const crossProjectFactors = deriveSelectedOfferFactors({ ...selectedOffer,
          selected: [{ ...selectedOffer.selected[0]!, socialProfilePromotion: crossProjectPromotion }],
          projects: [...proofState.projects, unrelatedProject] });
        assert.equal(crossProjectFactors.some(item => item.factor === 'R3'), false,
          'A valid proof for another project cannot support the selected advertisement scope');
      }
    };
    const profileNative = await saveProfileNativePost('nativebuilder', 'ProfileOwnedPresentation');
    let profileNativeState = await readState({ materialIds: [profileNative.post.saved.materialId] });
    let profileNativeMaterial = profileNativeState.materials.find(item => item.id === profileNative.post.saved.materialId)!;
    assert.equal(profileNativeMaterial.kind, 'advertisement', 'A current confirmed Instagram project profile supports ordinary project promotion');
    assert.equal(profileNativeMaterial.metadata.socialPromotionProof, undefined, 'Profile-native promotion does not counterfeit website-chain proof');
    await assertConstructionFactor(profileNativeMaterial.id, profileNative.post.saved.sourceVersionId);
    const publicProfileNativeDto = await getMaterial(profileNativeMaterial.id, { includeReading: true });
    assert.equal(publicProfileNativeDto?.rights, 'metadata_only');
    assert.equal(publicProfileNativeDto?.kind, 'advertisement',
      'The current retained profile proof classifies its native post in the public metadata-only DTO');
    const publicProfileNativeVersion = publicProfileNativeDto?.versions.find(item => item.id === publicProfileNativeDto.currentVersionId);
    assert.equal(publicProfileNativeVersion?.metadata?.materialReading, undefined,
      'Metadata-only profile promotion does not disclose retained semantic reading');
    assert.equal(publicProfileNativeVersion?.metadata?.pageReview, undefined,
      'Metadata-only profile promotion does not disclose the private archive pointer');
    assert.deepEqual(publicProfileNativeVersion?.fragments, [],
      'Metadata-only profile promotion does not disclose private capture fragments');

    const unavailableContext: ConnectorContext = { ...context,
      extractMaterial: async input => unavailablePageReview(input, 'Offline retained-review regression') };
    const retainedAttempt = await processCollectedMaterial({ source, context: unavailableContext,
      normalized: profileNative.postNormalized, document: profileNative.postDocument, target,
      persist: value => ingestSourceRecord({ normalized: value, document: profileNative.postDocument, target }) });
    profileNativeState = await readState({ materialIds: [retainedAttempt.saved.materialId] });
    profileNativeMaterial = profileNativeState.materials.find(item => item.id === retainedAttempt.saved.materialId)!;
    assert.equal(profileNativeMaterial.kind, 'advertisement',
      'Retained semantics preserve current profile-backed classification');
    await assertConstructionFactor(profileNativeMaterial.id, profileNative.post.saved.sourceVersionId);
    const unrelatedPostUrl = profileNative.postDocument.url;
    const unrelatedNormalized = await publicWebSearchAdapter.normalize({ document: profileNative.postDocument,
      record: { externalId: profileNative.postNormalized.externalId, url: unrelatedPostUrl, data: { target: unrelatedTarget } },
      access: { status: 'available', message: 'Offline unrelated-target replay', checkedAt: profileNative.postDocument.fetchedAt } }, context);
    unrelatedNormalized.parserVersion = `${unrelatedNormalized.parserVersion}:unrelated-target`;
    unrelatedNormalized.metadata.discoveredOn = profileNative.postNormalized.metadata.discoveredOn;
    unrelatedNormalized.metadata.linkRelation = profileNative.postNormalized.metadata.linkRelation;
    unrelatedNormalized.metadata.profileInventory = profileNative.postNormalized.metadata.profileInventory;
    unrelatedNormalized.metadata.linkLocator = profileNative.postNormalized.metadata.linkLocator;
    unrelatedNormalized.metadata.linkText = profileNative.postNormalized.metadata.linkText;
    delete unrelatedNormalized.metadata.socialPromotionProof;
    const unrelatedAttempt = await processCollectedMaterial({ source, context, normalized: unrelatedNormalized,
      document: profileNative.postDocument, target: unrelatedTarget,
      persist: value => ingestSourceRecord({ normalized: value, document: profileNative.postDocument, target: unrelatedTarget }) });
    let unrelatedState = await readState({ materialIds: [unrelatedAttempt.saved.materialId] });
    let unrelatedMaterial = unrelatedState.materials.find(item => item.id === unrelatedAttempt.saved.materialId)!;
    assert.equal(unrelatedMaterial.kind, 'advertisement', 'Unrelated target classification cannot demote another current project promotion');
    assert.ok(unrelatedMaterial.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id));
    assert.equal(unrelatedMaterial.links.some(link => link.confirmed && link.subject.type === 'project'
      && link.subject.id === unrelatedProject.id), false, 'The unrelated query target does not gain a project link');
    const unrelatedRetained = await processCollectedMaterial({ source, context: unavailableContext, normalized: unrelatedNormalized,
      document: profileNative.postDocument, target: unrelatedTarget,
      persist: value => ingestSourceRecord({ normalized: value, document: profileNative.postDocument, target: unrelatedTarget }) });
    unrelatedState = await readState({ materialIds: [unrelatedRetained.saved.materialId] });
    unrelatedMaterial = unrelatedState.materials.find(item => item.id === unrelatedRetained.saved.materialId)!;
    assert.equal(unrelatedMaterial.kind, 'advertisement', 'Retained semantics preserve valid promotion for another confirmed project');
    assert.ok(unrelatedMaterial.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id));
    assert.equal(unrelatedMaterial.links.some(link => link.confirmed && link.subject.type === 'project'
      && link.subject.id === unrelatedProject.id), false);

    let parentJobId = '';
    await mutateState(state => { parentJobId = createJobInState(state, { kind: 'discovery', key: 'profile-native-parent',
      subject: { type: 'project', id: project.id }, sourceId: source.id, regionId: project.regionId, payload: { target } }).id; },
    { scope: { projectIds: [project.id] } });
    const parentJob = (await readState({ projectIds: [project.id] })).jobs.find(job => job.id === parentJobId)!;
    const profileSeed = { materialId: profileNative.profile.saved.materialId,
      sourceVersionId: profileNative.profile.saved.sourceVersionId, profileUrl: profileNative.profileUrl };
    await enqueueConfirmedInstagramProfile(source, target, parentJob, profileSeed);
    await enqueueConfirmedInstagramProfile(source, target, parentJob, profileSeed);
    let queuedState = await readState({ projectIds: [project.id] });
    const profileChildren = queuedState.jobs.filter(job => job.kind === 'discovery' && job.sourceId === source.id
      && job.payload.url === 'https://www.instagram.com/nativebuilder/posts'
      && (job.payload.instagramProfileMaterial as { materialId?: string } | undefined)?.materialId === profileSeed.materialId);
    assert.equal(profileChildren.length, 1, 'Repeated confirmed-profile admission creates one idempotent native/posts child');
    assert.equal(await confirmedInstagramProfileJobAllowed(profileChildren[0]!), true);
    await mutateState(state => {
      const account = state.materials.find(item => item.id === profileSeed.materialId)!;
      for (const link of account.links) if (link.subject.type === 'project' && link.subject.id === project.id) link.confirmed = false;
    }, { scope: { materialIds: [profileSeed.materialId] } });
    queuedState = await readState({ projectIds: [project.id] });
    const revokedChild = queuedState.jobs.find(job => job.id === profileChildren[0]!.id)!;
    assert.equal(await confirmedInstagramProfileJobAllowed(revokedChild), false, 'Revoking profile identity blocks its queued native inventory');
    const candidateUrl = 'https://www.instagram.com/searchcandidate/';
    const candidateDocument: FetchedDocument = { ...website, url: candidateUrl, requestedUrl: candidateUrl,
      body: Buffer.from('<main><h1>Search candidate (@searchcandidate) • Instagram photos and videos</h1><p>Log in to Instagram</p></main>') };
    const candidateNormalized = await publicWebSearchAdapter.normalize({ document: candidateDocument,
      record: { externalId: candidateUrl, url: candidateUrl, data: { target, instagramProfileCandidate: true } },
      access: { status: 'available', message: 'Offline search-discovered Instagram candidate', checkedAt: candidateDocument.fetchedAt } }, context);
    const candidateSaved = await processCollectedMaterial({ source, context, normalized: candidateNormalized,
      document: candidateDocument, target,
      persist: value => ingestSourceRecord({ normalized: value, document: candidateDocument, target }) });
    const candidateState = await readState({ materialIds: [candidateSaved.saved.materialId] });
    const candidateMaterial = candidateState.materials.find(item => item.id === candidateSaved.saved.materialId)!;
    assert.equal(candidateMaterial.metadata.instagramProfileCandidate, true);
    assert.equal(candidateMaterial.links.some(link => link.confirmed && link.subject.type === 'project'
      && link.subject.id === project.id), false, 'A search URL candidate does not establish project membership');
    const candidateParentId = (await mutateState(state => createJobInState(state, { kind: 'discovery',
      key: 'profile-candidate-parent', subject: { type: 'project', id: project.id }, sourceId: source.id,
      regionId: project.regionId, payload: { target } }).id, { scope: { projectIds: [project.id] } }));
    const candidateParent = (await readState({ projectIds: [project.id] })).jobs.find(job => job.id === candidateParentId)!;
    const candidateSeed = { materialId: candidateSaved.saved.materialId,
      sourceVersionId: candidateSaved.saved.sourceVersionId, profileUrl: candidateUrl };
    await enqueueInstagramProfileCandidate(source, context, target, candidateParent, candidateSeed);
    await enqueueInstagramProfileCandidate(source, context, target, candidateParent, candidateSeed);
    let candidateChildren = (await readState({ projectIds: [project.id] })).jobs.filter(job => job.kind === 'discovery'
      && job.payload.instagramProfileCandidateMaterial
      && typeof job.payload.instagramProfileCandidateMaterial === 'object'
      && 'materialId' in job.payload.instagramProfileCandidateMaterial
      && job.payload.instagramProfileCandidateMaterial.materialId === candidateSeed.materialId);
    assert.equal(candidateChildren.length, 1, 'Candidate admission is idempotent without profile confirmation');
    assert.equal(candidateChildren[0]!.payload.url, 'https://www.instagram.com/searchcandidate/posts');
    assert.equal(await instagramProfileCandidateJobAllowed(candidateChildren[0]!), true);
    await mutateState(state => {
      const material = state.materials.find(item => item.id === candidateSeed.materialId)!;
      material.metadata.instagramProfileCandidate = false;
    }, { scope: { materialIds: [candidateSeed.materialId] } });
    candidateChildren = (await readState({ projectIds: [project.id] })).jobs.filter(job => job.kind === 'discovery'
      && job.payload.instagramProfileCandidateMaterial
      && typeof job.payload.instagramProfileCandidateMaterial === 'object'
      && 'materialId' in job.payload.instagramProfileCandidateMaterial
      && job.payload.instagramProfileCandidateMaterial.materialId === candidateSeed.materialId);
    assert.equal(await instagramProfileCandidateJobAllowed(candidateChildren[0]!), false,
      'Removing current candidate provenance blocks its queued inventory');

    const foreignProfileNative = await saveProfileNativePost('foreignpublisher', 'ForeignProfilePresentation',
      'Региональная лента новостей и объявления организаций Оскемена.');
    const foreignState = await readState({ materialIds: [foreignProfileNative.post.saved.materialId] });
    const foreignMaterial = foreignState.materials.find(item => item.id === foreignProfileNative.post.saved.materialId)!;
    assert.equal(foreignMaterial.kind, 'news', 'A foreign account without same-project identity cannot promote its linked post');
    assert.equal(foreignState.riskFacts.some(row => row.subject.type === 'material' && row.subject.id === foreignMaterial.id
      && row.fact.factor === 'R3'), false);

    const staleProfileNative = await saveProfileNativePost('stalebuilder', 'StaleProfilePresentation');
    const refreshedProfileDocument: FetchedDocument = { ...staleProfileNative.profileDocument,
      body: Buffer.from(`<main><p>${ownText}</p><a href="https://www.instagram.com/stalebuilder/reel/OtherProfilePost/">
        Другой пост о проекте</a></main>`) };
    const refreshedProfile = await publicWebSearchAdapter.normalize({ document: refreshedProfileDocument,
      record: { externalId: staleProfileNative.profileUrl, url: staleProfileNative.profileUrl, data: { target } },
      access: { status: 'available', message: 'Offline refreshed Instagram profile', checkedAt: refreshedProfileDocument.fetchedAt } }, context);
    await processCollectedMaterial({ source, context, normalized: refreshedProfile, document: refreshedProfileDocument, target,
      persist: value => ingestSourceRecord({ normalized: value, document: refreshedProfileDocument, target }) });
    const stalePost = await processCollectedMaterial({ source, context, normalized: staleProfileNative.postNormalized,
      document: staleProfileNative.postDocument, target,
      persist: value => ingestSourceRecord({ normalized: value, document: staleProfileNative.postDocument, target }) });
    const staleState = await readState({ materialIds: [stalePost.saved.materialId] });
    assert.equal(staleState.materials.find(item => item.id === stalePost.saved.materialId)!.kind, 'news',
      'An old inventory locator cannot be reused after current profile capture changes');
    const first = await savePost('OwnedPresentation');
    const state = await readState({ materialIds: [first.saved.materialId] });
    const material = state.materials.find(item => item.id === first.saved.materialId)!;
    assert.equal(material.kind, 'advertisement', 'Organic first-party project presentation needs no purchase CTA');
    assert.ok(material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id));
    const version = material.versions.find(item => item.id === material.currentVersionId)!;
    const archive = await readArchivedMaterialReview(version.metadata!.pageReview);
    const proof = version.metadata!.socialPromotionProof as { account: { sourceVersionId: string }; promotion: { kind: string } };
    const websiteFallbackNative = await saveProfileNativePost('websitefallback', 'WebsiteFallbackPresentation');
    websiteFallbackNative.postNormalized.metadata.socialPromotionProof = proof;
    const staleWebsiteProofReplay = await processCollectedMaterial({ source, context, normalized: websiteFallbackNative.postNormalized,
      document: websiteFallbackNative.postDocument, target,
      persist: value => ingestSourceRecord({ normalized: value, document: websiteFallbackNative.postDocument, target }) });
    const staleWebsiteState = await readState({ materialIds: [staleWebsiteProofReplay.saved.materialId] });
    assert.equal(staleWebsiteState.materials.find(item => item.id === staleWebsiteProofReplay.saved.materialId)!.kind, 'advertisement',
      'An inapplicable website proof does not hide a current, independently validated profile proof');
    assert.equal(proof.account.sourceVersionId, site.saved.sourceVersionId); assert.equal(proof.promotion.kind, 'promotion');
    assert.equal(archive.review.material.kind, 'social_media_post', 'The immutable model review is not rewritten');
    const dto = await getMaterial(material.id, { includeReading: true, readingActor: { id: 'promotion-reader', role: 'analyst' } });
    assert.equal(dto?.kind, 'advertisement', 'DTO uses the same exact proof instead of changing ad back to news');
    const publicDto = await getMaterial(material.id, { includeReading: true });
    assert.equal(publicDto?.rights, 'metadata_only', 'The regression exercises a public metadata-only material');
    assert.equal(publicDto?.kind, 'advertisement', 'Public metadata-only DTO keeps validated promotion classification without enabling public semantic reading');
    assert.equal(publicDto?.versions.find(item => item.id === publicDto.currentVersionId)?.metadata?.materialReading, undefined,
      'Metadata-only promotion does not disclose the retained semantic reading');
    const repeated = await savePost('OwnedPresentation');
    const after = await readState({ materialIds: [repeated.saved.materialId] });
    const retained = after.materials.find(item => item.id === material.id)!;
    assert.equal(retained.kind, 'advertisement'); assert.deepEqual(retained.versions, material.versions, 'Replay preserves immutable acquisition history');
    const outsider = await savePost('OtherPublisher', 'unconfirmedpublisher');
    assert.equal((await readState({ materialIds: [outsider.saved.materialId] })).materials.find(item => item.id === outsider.saved.materialId)!.kind, 'news');
    await mutateState(current => { for (const link of current.materials.find(item => item.id === site.saved.materialId)!.links) link.confirmed = false; }, { scope: { materialIds: [site.saved.materialId] } });
    const unowned = await savePost('RevokedWebsite');
    assert.equal((await readState({ materialIds: [unowned.saved.materialId] })).materials.find(item => item.id === unowned.saved.materialId)!.kind, 'news', 'A no-longer-confirmed website cannot issue new account attribution');
    const unavailable = await savePost('UnavailableCapture', 'trustedbuilder', true);
    const unavailableDto = await getMaterial(unavailable.saved.materialId, { includeReading: true });
    assert.equal(unavailableDto?.rights, 'metadata_only');
    assert.equal(unavailableDto?.versions.find(item => item.id === unavailableDto.currentVersionId)?.metadata?.materialReading,
      undefined, 'Metadata-only unavailable captures do not expose reading status metadata');
    const retainedReview = material.versions.find(item => item.id === material.currentVersionId)?.metadata?.pageReview as
      { storageKey?: string } | undefined;
    assert.ok(retainedReview?.storageKey);
    await rm(join(directory, retainedReview.storageKey));
    const brokenArchiveDto = await getMaterial(material.id, { includeReading: true });
    assert.equal(brokenArchiveDto?.rights, 'metadata_only');
    assert.equal(brokenArchiveDto?.versions.find(item => item.id === brokenArchiveDto.currentVersionId)?.metadata?.materialReading,
      undefined, 'Metadata-only broken archives do not expose unavailable status metadata');
  } finally {
    await closeQueues?.(); await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end(); process.env = environment; await rm(directory, { recursive: true, force: true });
  }
});
