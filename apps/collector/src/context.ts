import { createPlaywrightBrowserBridge, DEFAULT_HTTP_LIMITS, documentByteLimit, SafeHttpClient } from '../../../packages/connectors/src/index.js';
import { GOOGLE_SEARCH_PAGE_HOSTS } from '../../../packages/connectors/src/adapters/google-search.js';
import type { ConnectorContext, DocumentExtraction, FetchedDocument, NormalizedSourceRecord, SourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import type { CaptureEvidence, MaterialCapture, PageReviewResult, SocialPromotionProof } from '../../../packages/connectors/src/page-review.js';
import { reviewedMaterialKind, validateSocialPromotionProof } from '../../../packages/connectors/src/page-review.js';
import { krishaHousingPageKind } from '../../../packages/analysis-contracts/src/offer-factors.js';
import { isNativeHousingCatalogueCard } from '../../../packages/connectors/src/adapters/project-page-facts.js';
import { buildMaterialCapture } from '../../../packages/connectors/src/material-capture.js';
import { canonicalJson, canonicalUrl, sha256 } from '../../../packages/connectors/src/hash.js';
import { isDocumentFileLink, isServiceNavigationLink, safeUrl } from '../../../packages/connectors/src/adapters/public-web-links.js';
import { cityAliases, projectSearchName } from '../../../packages/connectors/src/entity-match.js';
import { canReusePageReview, unavailablePageReview, validateStoredPageReview } from '../../analysis/src/page-review-contracts.js';
import { archiveMaterialReview, findReusableMaterialReview, readArchivedMaterialReview } from '../../../packages/db/src/ingest.js';
import { confirmedMaterialRelevance, findNativeAdvertisementImageReview, loadMaterialIdentityCandidates, materialEvidence, materialHasTargetSupport, nativeAdvertisementImageContext, nativeAdvertisementImageReview, rejectedMaterialRelevance, resolveMaterialIdentities } from '../../../packages/db/src/source-links.js';
import { storage } from '../../../packages/db/src/storage.js';
import type { DurableJob, Source } from '../../../packages/domain/src/index.js';
import { createJobInState } from '../../../packages/db/src/queue.js';
import { mutateState, readState, type StoreState } from '../../../packages/db/src/state.js';
import { extractSocialProfiles, type SocialProfile } from '../../../packages/connectors/src/social-profiles.js';
import { projectTarget, sourceCredentials, targetSubject } from './targets.js';
import { searchNativeWebUrls } from './native-web-search.js';
import { loadTargetWebPresence } from '../../../packages/db/src/web-presence.js';
import { loadProjectLocationWitnesses } from '../../../packages/db/src/project-location-witness.js';
import { runEvePageReview } from '../../analysis/src/page-review-eve.js';
import { hasPdfSignature } from '../../../packages/connectors/src/documents.js';
import { INSTAGRAM_POST_TYPE } from '../../../packages/analysis-contracts/src/structured-facts.js';
import { redactSensitiveText } from '../../../packages/analysis-contracts/src/validation.js';
import { prepareIdentityInput, resolveSourceIdentity } from '../../analysis/src/identity.js';
import { extractDocument } from '../../../packages/connectors/src/extraction.js';
import { prepareImageForReview } from '../../../packages/images/src/index.js';
import { reviewProjectImage } from '../../analysis/src/image-review.js';
import { nativeMetaAdvertiserProfile } from '../../../packages/connectors/src/facebook-gallery.js';
import { readJob } from '../../../packages/db/src/reads.js';

const httpClient = new SafeHttpClient();

/** Shared parser dependency; offline integration fixtures replace only this boundary. */
export const materialParser = { run: runEvePageReview };
/** Existing identity purpose, bounded text only; never receives PDF bytes or a detailed-reading task. */
export const materialRelevanceMatcher = { run: resolveSourceIdentity };
/** Association only: a visual result never grants gallery or public-ad-preview permission. */
export const nativeAdvertisementImageReviewer = { run: reviewProjectImage };
const RELEVANCE_LIMITS = { maxMaterialCharacters: 32_000, maxInputTokens: 140_000 };

export function createConnectorContext(source: Source, signal?: AbortSignal): ConnectorContext {
  const extractions = new Map<string, Promise<PageReviewResult>>();
  const extractMaterial: NonNullable<ConnectorContext['extractMaterial']> = input => {
    const capture = input.capture;
    const key = capture.captureHash;
    let result = extractions.get(key);
    if (!result) {
      result = materialParser.run(input);
      extractions.set(key, result);
      void result.then(review => { if (!canReusePageReview(review, capture)) extractions.delete(key); }, () => extractions.delete(key));
    }
    return result;
  };
  const browser = source.config.browser && typeof source.config.browser === 'object' && !Array.isArray(source.config.browser) ? source.config.browser : undefined;
  const browserSettings = browser ? Object.fromEntries(Object.entries(browser)) : undefined;
  const pageHosts = Array.isArray(source.config.domains) ? source.config.domains.filter((value): value is string => typeof value === 'string') : [];
  const ads = ['meta-ads', 'google-ads'].includes(source.adapterId);
  const renderedPage = (source.adapterId === 'developer-page' || source.adapterId.startsWith('developer-')) && source.config.renderJavaScript === true && pageHosts.length > 0;
  const googleSearch = ['public-web-search', 'project-documents'].includes(source.adapterId);
  const searxngWarpEngines = process.env.SEARXNG_WARP_ENGINES?.split(",").map(engine => engine.trim()).filter(Boolean);
  return {
    http: { request: (url, options = {}) => httpClient.request(url, { ...options, documentMaxBytes: documentByteLimit(options.documentMaxBytes), limits: { ...options.limits,
      minIntervalMs: Math.max(source.schedule.minDelayMs, options.limits?.minIntervalMs || 0),
      maxBytes: Math.min(30 * 1024 * 1024, options.limits?.maxBytes ?? DEFAULT_HTTP_LIMITS.maxBytes) } }) },
    signal, settings: source.config, credentials: sourceCredentials(source),
    ...(googleSearch && process.env.SEARXNG_URL?.trim() ? { searxngUrl: process.env.SEARXNG_URL.trim() } : {}),
    ...(googleSearch && searxngWarpEngines?.length ? { searxngWarpEngines } : {}),
    saveDiscoveryContinuation: async value => (await storage.put(Buffer.from(JSON.stringify(value), 'utf8'), 'private')).key,
    loadDiscoveryContinuation: async key => {
      if (!/^private\/[a-f0-9]{2}\/[a-f0-9]{64}$/u.test(key)) throw new Error('INVALID_DISCOVERY_CONTINUATION_KEY');
      return JSON.parse(Buffer.from(await storage.get(key)).toString('utf8')) as unknown;
    },
    permissions: { automatedCollection: source.config.automatedCollection === true, aiUse: source.config.aiUse === true, publicDisplay: source.config.publicDisplay === true },
    confirmedDomains: Array.isArray(source.config.confirmedDomains) ? source.config.confirmedDomains.filter((value): value is string => typeof value === 'string') : [],
    confirmedAdvertiserIds: Array.isArray(source.config.confirmedAdvertiserIds) ? source.config.confirmedAdvertiserIds.filter((value): value is string => typeof value === 'string') : [],
    ...(googleSearch && source.config.automatedCollection === true && source.config.aiUse === true && source.config.nativeWebSearch !== false ?
      { searchUrlCandidates: searchNativeWebUrls } : {}),
    ...(source.config.automatedCollection === true && source.config.aiUse === true ? { extractMaterial } : {}),
    ...((ads || renderedPage || googleSearch) && source.config.automatedCollection === true ? { browser: createPlaywrightBrowserBridge({
      executablePath: typeof browserSettings?.executablePath === 'string' ? browserSettings.executablePath : undefined,
      ...(source.adapterId === 'google-ads' ? { googleAdsNativeHttp: true, ocr: browserSettings?.ocr === true,
        ...(typeof browserSettings?.ocrLanguages === 'string' ? { ocrLanguages: browserSettings.ocrLanguages } : {}),
        ...(typeof browserSettings?.ocrExecutablePath === 'string' ? { ocrExecutablePath: browserSettings.ocrExecutablePath } : {}) } : {}),
      ...(googleSearch ? { googleSearch: true } : {}),
      minIntervalMs: source.schedule.minDelayMs, ...(googleSearch ? { pageHosts: [...GOOGLE_SEARCH_PAGE_HOSTS] } : renderedPage ? { pageHosts } : {}),
      // Search rendering never inherits arbitrary project domains or configured third-party resources.
      resourceHosts: googleSearch ? ['www.gstatic.com', 'fonts.gstatic.com', 'fonts.googleapis.com'] :
        Array.isArray(browserSettings?.resourceHosts) ? browserSettings.resourceHosts.filter((value): value is string => typeof value === 'string') : undefined,
    }) } : {}),
  };
}

/** Website confirmation is read afresh from stored source evidence, never trusted from a queued target. */
export async function withTargetWebPresence(context: ConnectorContext, source: Source, target?: SourceTarget): Promise<ConnectorContext> {
  if (!target || context.permissions?.automatedCollection !== true || !['public-web-search', 'project-documents', 'developer-page', 'google-ads', 'telegram-web'].includes(source.adapterId)) return context;
  context.signal?.throwIfAborted();
  const presence = await loadTargetWebPresence(target);
  context.signal?.throwIfAborted();
  const configuredDomains = Array.isArray(source.config.domains) ? source.config.domains.filter((value): value is string => typeof value === 'string') : [];
  const previousDomains = Array.isArray(context.settings?.targetDomains) ? context.settings.targetDomains.filter((value): value is string => typeof value === 'string') : [];
  const refreshBrowser = source.adapterId === 'developer-page' && source.config.renderJavaScript === true &&
    (previousDomains.join('\0') !== presence.domains.join('\0') || !context.browser && presence.domains.length > 0);
  const targetBrowser = refreshBrowser ? createConnectorContext({ ...source, config: { ...source.config, domains: [...new Set([...configuredDomains, ...presence.domains])] } }, context.signal).browser : undefined;
  return { ...context, confirmedDomains: [...new Set([...(context.confirmedDomains ?? []), ...presence.domains])],
    ...(refreshBrowser ? { browser: targetBrowser } : {}),
    settings: { ...context.settings, targetDomains: presence.domains, targetWebsiteUrls: presence.websiteUrls, targetWebsiteCandidates: presence.websiteCandidates ?? [],
      targetDocumentIdentifiers: presence.documentIdentifiers, targetProjectLocationWitnesses: presence.projectLocationWitnesses ?? [], linkedSocialProfiles: presence.socialProfiles } };
}

/** Source-backed outbound links remain candidates, never account ownership or project identity. */
export function linkedInstagramProfiles(context: ConnectorContext): SocialProfile[] {
  const profiles = context.settings?.linkedSocialProfiles;
  if (!Array.isArray(profiles)) return [];
  return profiles.flatMap(value => {
    if (!value || typeof value !== 'object' || value.platform !== 'instagram' || value.status !== 'linked_candidate'
      || typeof value.url !== 'string' || !value.provenance || typeof value.provenance !== 'object'
      || typeof value.provenance.sourceUrl !== 'string' || typeof value.provenance.locator !== 'string'
      || !value.provenance.locator || typeof value.provenance.quote !== 'string' || !value.provenance.quote.trim()) return [];
    return extractSocialProfiles([{ url: value.url, text: value.provenance.quote, locator: value.provenance.locator }], value.provenance.sourceUrl)
      .filter(profile => profile.platform === 'instagram').map(profile => ({ ...profile, url: profile.url.toLowerCase() }));
  });
}

/** Ordinary native discovery children do not replace or consume the web-search cursor/budget. */
export async function enqueueLinkedInstagramProfiles(source: Source, context: ConnectorContext, target: SourceTarget | undefined, parent: DurableJob): Promise<void> {
  if (source.adapterId !== 'public-web-search' || !source.enabled || !source.discoveryEnabled
    || source.config.automatedCollection !== true || context.permissions?.automatedCollection !== true
    || !target || !target.projectId && !target.companyId || parent.payload.linkedSocialProfile) return;
  const profiles = linkedInstagramProfiles(context);
  if (!profiles.length) return;
  const subject = targetSubject(target);
  const parentId = typeof parent.payload.researchSourceJobId === 'string' ? parent.payload.researchSourceJobId
    : typeof parent.payload.discoveryJobId === 'string' ? parent.payload.discoveryJobId : parent.id;
  const plans = profiles.map(profile => {
    const url = `${profile.url}/posts`;
    return { profile, url, key: `linked-instagram-${sha256(canonicalJson({ parentId, sourceId: source.id, subject, url }))}` };
  });
  await mutateState(state => {
    const currentParent = state.jobs.find(job => job.id === parent.id);
    const root = typeof parent.payload.researchRequestId === 'string' ? state.jobs.find(job => job.id === parent.payload.researchRequestId) : undefined;
    if (!currentParent || currentParent.cancelRequested || currentParent.status === 'cancelled'
      || root?.cancelRequested || root?.status === 'cancelled') return;
    for (const { profile, url, key } of plans) {
      const cursors = source.config.discoveryCursors;
      const cursor = cursors && typeof cursors === 'object' && !Array.isArray(cursors)
        ? Reflect.get(cursors, `${subject.type}:${subject.id}:instagram:${url}`) : undefined;
      const child = createJobInState(state, { kind: 'discovery', key, subject, sourceId: source.id, regionId: parent.regionId,
        payload: { target, url, limit: source.schedule.maxRequestsPerRun, remaining: source.schedule.maxRequestsPerRun,
          linkedSocialProfile: profile, socialDiscoveryKey: key, discoveryJobId: parentId,
          ...(typeof cursor === 'string' ? { cursor } : {}),
          ...(root ? { researchRequestId: root.id, researchSourceJobId: parentId } : {}) } });
      // Configuration is terminal until an operator explicitly retries; web discovery stays independent.
      if (!process.env.INSTAGRAM_COOKIES_FILE && child.status === 'queued' && child.attempts === 0) {
        const access = { status: 'needs_configuration', checkedAt: new Date().toISOString(),
          message: 'Для обхода Instagram нужен явно подключённый файл сессии INSTAGRAM_COOKIES_FILE. Публикации аккаунта не запрашивались; сбор историй не включён.' };
        child.status = 'needs_configuration'; child.stage = 'instagram-credentials'; child.error = access.message;
        child.finishedAt = access.checkedAt; child.result = { access };
      }
    }
  }, { scope: { sourceIds: [source.id], jobIds: [parent.id, parentId, ...plans.map(plan => `job-${sha256(plan.key).slice(0, 40)}`),
    ...(typeof parent.payload.researchRequestId === 'string' ? [parent.payload.researchRequestId] : [])] } });
}
type ConfirmedInstagramMaterial = { materialId: string; sourceVersionId: string; profileUrl: string };

function instagramAccountUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    const parts = url.pathname.split('/').filter(Boolean);
    if (url.protocol !== 'https:' || !['instagram.com', 'www.instagram.com'].includes(url.hostname.toLowerCase())
      || parts.length !== 1 || !/^[a-z0-9._]{1,30}$/iu.test(parts[0]!)) return undefined;
    return `https://www.instagram.com/${parts[0]!.toLowerCase()}`;
  } catch { return undefined; }
}

function confirmedInstagramMaterialInState(state: StoreState, input: ConfirmedInstagramMaterial, target: SourceTarget): boolean {
  if (!target.projectId) return false;
  const profileUrl = instagramAccountUrl(input.profileUrl);
  if (!profileUrl) return false;
  const project = state.projects.find(item => item.id === target.projectId);
  const subject = targetSubject(target);
  const material = state.materials.find(item => item.id === input.materialId && item.sourceId === 'public-web-search');
  if (!project || project.archivedAt || project.redirectedTo || !material) return false;
  const version = material.versions.find(item => item.id === material.currentVersionId);
  const capture = version && state.sourceVersions.find(item => item.id === version.sourceVersionId);
  const account = instagramAccountUrl(material?.url);
  const checks = material?.metadata.identityChecks;
  const check = checks && typeof checks === 'object' ? Reflect.get(checks, `${subject.type}:${subject.id}`) : undefined;
  const reviewPointer = version?.metadata?.pageReview as { captureHash?: unknown; fingerprint?: unknown; rawHash?: unknown } | undefined;
  return !!material && !!version && !!capture && version.sourceVersionId === input.sourceVersionId
    && version.rawHash === capture.rawHash && version.significantHash === material.metadata.identityContentHash
    && reviewPointer?.captureHash === material.metadata.identityCaptureHash
    && reviewPointer?.fingerprint === material.metadata.identityReviewFingerprint && reviewPointer?.rawHash === version.rawHash
    && account === profileUrl && account === instagramAccountUrl(capture.url)
    && !!check && typeof check === 'object' && check.status === 'matched'
    && check.subject?.type === subject.type && check.subject?.id === subject.id
    && material.links.some(link => link.confirmed && link.subject.type === subject.type && link.subject.id === subject.id);
}

async function confirmedInstagramMaterialCurrent(state: StoreState, input: ConfirmedInstagramMaterial, target: SourceTarget): Promise<boolean> {
  if (!confirmedInstagramMaterialInState(state, input, target)) return false;
  const material = state.materials.find(item => item.id === input.materialId)!;
  const version = material.versions.find(item => item.id === material.currentVersionId)!;
  try {
    const archived = await readArchivedMaterialReview(version.metadata?.pageReview);
    return archived.capture.origin.rawHash === version.rawHash
      && instagramAccountUrl(archived.capture.origin.sourceUrl) === instagramAccountUrl(input.profileUrl)
      && archived.pointer.captureHash === material.metadata.identityCaptureHash
      && archived.pointer.fingerprint === material.metadata.identityReviewFingerprint;
  } catch { return false; }
}

/** A confirmed current Instagram profile material seeds the same native inventory as a website-linked profile. */
export async function enqueueConfirmedInstagramProfile(source: Source, target: SourceTarget | undefined, parent: DurableJob,
  input: ConfirmedInstagramMaterial): Promise<void> {
  if (source.adapterId !== 'public-web-search' || !source.enabled || !source.discoveryEnabled
    || source.config.automatedCollection !== true || source.config.aiUse !== true || !target?.projectId
    || !instagramAccountUrl(input.profileUrl)) return;
  const state = await readState({ materialIds: [input.materialId], projectIds: [target.projectId] });
  if (!await confirmedInstagramMaterialCurrent(state, input, target)) return;
  const profileUrl = instagramAccountUrl(input.profileUrl)!;
  const url = `${profileUrl}/posts`;
  const subject = targetSubject(target);
  const rootId = typeof parent.payload.researchSourceJobId === 'string' ? parent.payload.researchSourceJobId
    : typeof parent.payload.discoveryJobId === 'string' ? parent.payload.discoveryJobId : parent.id;
  const requestId = typeof parent.payload.researchRequestId === 'string' ? parent.payload.researchRequestId : undefined;
  const key = `linked-instagram-${sha256(canonicalJson({ parentId: rootId, sourceId: source.id, subject, url }))}`;
  await mutateState(current => {
    const currentParent = current.jobs.find(job => job.id === parent.id);
    const root = requestId ? current.jobs.find(job => job.id === requestId) : undefined;
    if (!currentParent || currentParent.cancelRequested || currentParent.status === 'cancelled'
      || requestId && (!root || root.cancelRequested || root.status === 'cancelled')
      || !confirmedInstagramMaterialInState(current, { ...input, profileUrl }, target)) return;
    const cursors = source.config.discoveryCursors;
    const cursor = cursors && typeof cursors === 'object' && !Array.isArray(cursors)
      ? Reflect.get(cursors, `${subject.type}:${subject.id}:instagram:${url}`) : undefined;
    const child = createJobInState(current, { kind: 'discovery', key, subject, sourceId: source.id, regionId: parent.regionId,
      inputVersionIds: [input.sourceVersionId], payload: { target, url, limit: source.schedule.maxRequestsPerRun,
        remaining: source.schedule.maxRequestsPerRun, instagramProfileMaterial: { ...input, profileUrl },
        socialDiscoveryKey: key, discoveryJobId: rootId, ...(typeof cursor === 'string' ? { cursor } : {}),
        ...(root ? { researchRequestId: root.id, researchSourceJobId: rootId } : {}) } });
    if (!process.env.INSTAGRAM_COOKIES_FILE && child.status === 'queued' && child.attempts === 0) {
      const access = { status: 'needs_configuration', checkedAt: new Date().toISOString(),
        message: 'Для обхода Instagram нужен явно подключённый файл сессии INSTAGRAM_COOKIES_FILE. Публикации аккаунта не запрашивались; сбор историй не включён.' };
      child.status = 'needs_configuration'; child.stage = 'instagram-credentials'; child.error = access.message;
      child.finishedAt = access.checkedAt; child.result = { access };
    }
  }, { scope: { sourceIds: [source.id], materialIds: [input.materialId], projectIds: [target.projectId],
    jobIds: [parent.id, rootId, ...(requestId ? [requestId] : []), `job-${sha256(key).slice(0, 40)}`] } });
}

/** Revalidate the exact current material identity before every confirmed-profile inventory request. */
export async function confirmedInstagramProfileJobAllowed(job: DurableJob): Promise<boolean> {
  const value = job.payload.instagramProfileMaterial;
  const target = job.payload.target as SourceTarget | undefined;
  if (!value || typeof value !== 'object' || typeof (value as ConfirmedInstagramMaterial).materialId !== 'string'
    || typeof (value as ConfirmedInstagramMaterial).sourceVersionId !== 'string'
    || typeof (value as ConfirmedInstagramMaterial).profileUrl !== 'string' || !target?.projectId
    || job.subject?.type !== 'project' || job.subject.id !== target.projectId
    || job.payload.url !== `${(value as ConfirmedInstagramMaterial).profileUrl}/posts`) return false;
  const input = value as ConfirmedInstagramMaterial;
  const state = await readState({ materialIds: [input.materialId], projectIds: [target.projectId] });
  return confirmedInstagramMaterialCurrent(state, input, target);
}
type CandidateInstagramMaterial = { materialId: string; sourceVersionId: string; profileUrl: string };

function candidateInstagramMaterialInState(state: StoreState, input: CandidateInstagramMaterial, target: SourceTarget): boolean {
  if (!target.projectId) return false;
  const profileUrl = instagramAccountUrl(input.profileUrl);
  if (!profileUrl) return false;
  const project = state.projects.find(item => item.id === target.projectId);
  const material = state.materials.find(item => item.id === input.materialId && item.sourceId === 'public-web-search');
  const version = material?.versions.find(item => item.id === material.currentVersionId);
  const capture = version && state.sourceVersions.find(item => item.id === version.sourceVersionId);
  return !!project && !project.archivedAt && !project.redirectedTo && !!material && !!version && !!capture
    && version.sourceVersionId === input.sourceVersionId && version.rawHash === capture.rawHash
    && instagramAccountUrl(material.url) === profileUrl && instagramAccountUrl(capture.url) === profileUrl
    && material.metadata.instagramProfileCandidate === true;
}

/** A search-discovered profile may seed native post candidates, never a profile identity or project link. */
export async function enqueueInstagramProfileCandidate(source: Source, context: ConnectorContext, target: SourceTarget | undefined,
  parent: DurableJob, input: CandidateInstagramMaterial): Promise<void> {
  if (source.adapterId !== 'public-web-search' || !source.enabled || !source.discoveryEnabled
    || source.config.automatedCollection !== true || source.config.aiUse !== true
    || context.permissions?.automatedCollection !== true || context.permissions.aiUse === false || !target?.projectId
    || !instagramAccountUrl(input.profileUrl)) return;
  const state = await readState({ materialIds: [input.materialId], projectIds: [target.projectId] });
  if (!candidateInstagramMaterialInState(state, input, target)) return;
  const profileUrl = instagramAccountUrl(input.profileUrl)!;
  const url = `${profileUrl}/posts`;
  const subject = targetSubject(target);
  const rootId = typeof parent.payload.researchSourceJobId === 'string' ? parent.payload.researchSourceJobId
    : typeof parent.payload.discoveryJobId === 'string' ? parent.payload.discoveryJobId : parent.id;
  const requestId = typeof parent.payload.researchRequestId === 'string' ? parent.payload.researchRequestId : undefined;
  const key = `linked-instagram-${sha256(canonicalJson({ parentId: rootId, sourceId: source.id, subject, url }))}`;
  await mutateState(current => {
    const currentParent = current.jobs.find(job => job.id === parent.id);
    const root = requestId ? current.jobs.find(job => job.id === requestId) : undefined;
    if (!currentParent || currentParent.cancelRequested || currentParent.status === 'cancelled'
      || requestId && (!root || root.cancelRequested || root.status === 'cancelled')
      || !candidateInstagramMaterialInState(current, { ...input, profileUrl }, target)) return;
    const cursors = source.config.discoveryCursors;
    const cursor = cursors && typeof cursors === 'object' && !Array.isArray(cursors)
      ? Reflect.get(cursors, `${subject.type}:${subject.id}:instagram:${url}`) : undefined;
    const child = createJobInState(current, { kind: 'discovery', key, subject, sourceId: source.id, regionId: parent.regionId,
      inputVersionIds: [input.sourceVersionId], payload: { target, url, limit: source.schedule.maxRequestsPerRun,
        remaining: source.schedule.maxRequestsPerRun, instagramProfileCandidateMaterial: { ...input, profileUrl },
        socialDiscoveryKey: key, discoveryJobId: rootId, ...(typeof cursor === 'string' ? { cursor } : {}),
        ...(root ? { researchRequestId: root.id, researchSourceJobId: rootId } : {}) } });
    if (!process.env.INSTAGRAM_COOKIES_FILE && child.status === 'queued' && child.attempts === 0) {
      const access = { status: 'needs_configuration', checkedAt: new Date().toISOString(),
        message: 'Для обхода Instagram нужен явно подключённый файл сессии INSTAGRAM_COOKIES_FILE. Публикации аккаунта не запрашивались; сбор историй не включён.' };
      child.status = 'needs_configuration'; child.stage = 'instagram-credentials'; child.error = access.message;
      child.finishedAt = access.checkedAt; child.result = { access };
    }
  }, { scope: { sourceIds: [source.id], materialIds: [input.materialId], projectIds: [target.projectId],
    jobIds: [parent.id, rootId, ...(requestId ? [requestId] : []), `job-${sha256(key).slice(0, 40)}`] } });
}

export async function instagramProfileCandidateJobAllowed(job: DurableJob): Promise<boolean> {
  const value = job.payload.instagramProfileCandidateMaterial;
  const target = job.payload.target as SourceTarget | undefined;
  if (!value || typeof value !== 'object' || typeof (value as CandidateInstagramMaterial).materialId !== 'string'
    || typeof (value as CandidateInstagramMaterial).sourceVersionId !== 'string'
    || typeof (value as CandidateInstagramMaterial).profileUrl !== 'string' || !target?.projectId
    || job.subject?.type !== 'project' || job.subject.id !== target.projectId
    || job.payload.url !== `${(value as CandidateInstagramMaterial).profileUrl}/posts`) return false;
  const input = value as CandidateInstagramMaterial;
  const state = await readState({ materialIds: [input.materialId], projectIds: [target.projectId] });
  return candidateInstagramMaterialInState(state, input, target);
}

type FacebookAlbumSeed = { parent: DurableJob; target: SourceTarget; materialId: string; sourceVersionId: string;
  profile: NonNullable<ReturnType<typeof nativeMetaAdvertiserProfile>> };
function facebookAlbumKey(input: FacebookAlbumSeed): string {
  return `facebook-album-${sha256(canonicalJson({ root: input.parent.payload.researchRequestId ?? input.parent.id,
    subject: targetSubject(input.target), profileId: input.profile.profileId }))}`;
}
/** Native advertiser association seeds acquisition, not company/project attribution. Called under the existing state lock. */
export function enqueueMetaAdvertiserAlbumInState(state: StoreState, input: FacebookAlbumSeed): DurableJob | undefined {
  if (!input.target.projectId && !input.target.companyId) return;
  const parent = state.jobs.find(job => job.id === input.parent.id);
  const rootId = input.parent.payload.researchRequestId;
  const root = typeof rootId === 'string' ? state.jobs.find(job => job.id === rootId) : undefined;
  if (!parent || parent.cancelRequested || parent.status === 'cancelled'
    || typeof rootId === 'string' && (!root || root.cancelRequested || root.status === 'cancelled')) return;
  if (input.target.projectId && typeof root?.payload.projectId === 'string' && root.payload.projectId !== input.target.projectId) return;
  const project = input.target.projectId ? state.projects.find(project => project.id === input.target.projectId) : undefined;
  if (input.target.projectId && (!project || project.archivedAt || project.redirectedTo)) return;
  const source = state.sources.find(source => source.id === 'public-web-search' && source.adapterId === 'public-web-search');
  if (!source?.enabled || !source.discoveryEnabled || source.config.automatedCollection !== true) return;
  const material = state.materials.find(material => material.id === input.materialId && material.sourceId === 'meta-ads');
  const version = material?.versions.find(version => version.sourceVersionId === input.sourceVersionId);
  const subject = targetSubject(input.target);
  const accepted = material?.links.some(link => link.confirmed && link.subject.type === subject.type && link.subject.id === subject.id);
  if (!accepted || !version || !version.metadata?.advertiserProfile || version.rawHash !== input.profile.captureRawHash
    || canonicalJson(version.metadata?.advertiserProfile) !== canonicalJson(input.profile)) return;
  const url = `${input.profile.profileUrl}photos`;
  const cursors = source.config.discoveryCursors;
  const cursor = cursors && typeof cursors === 'object' ? Reflect.get(cursors, `${subject.type}:${subject.id}:facebook:${url}`) : undefined;
  return createJobInState(state, { kind: 'discovery', key: facebookAlbumKey(input), subject, sourceId: source.id, regionId: parent.regionId,
    inputVersionIds: [input.sourceVersionId], payload: { target: input.target, url, limit: source.schedule.maxRequestsPerRun,
      remaining: source.schedule.maxRequestsPerRun, facebookAlbumProfile: { ...input.profile, materialId: input.materialId, sourceVersionId: input.sourceVersionId },
      socialDiscoveryKey: facebookAlbumKey(input), discoveryJobId: parent.id,
      ...(typeof cursor === 'string' ? { cursor } : {}), ...(root ? { researchRequestId: root.id,
        researchSourceJobId: parent.payload.researchSourceJobId ?? parent.id } : {}) } });
}
export async function enqueueMetaAdvertiserAlbum(input: { normalized: NormalizedSourceRecord; document: FetchedDocument;
  materialId: string; sourceVersionId: string; parent: DurableJob; target: SourceTarget }): Promise<void> {
  if (input.normalized.sourceId !== 'meta-ads' || input.normalized.metadata.transport !== 'meta-ready-collector') return;
  const profile = nativeMetaAdvertiserProfile(input.document, input.normalized.externalId);
  if (!profile || profile.captureRawHash !== input.normalized.rawHash) return;
  let target = input.target;
  if (!target.projectId && typeof input.parent.payload.researchRequestId === 'string') {
    const root = await readJob(input.parent.payload.researchRequestId);
    if (typeof root?.payload.projectId === 'string') {
      const state = await readState({ collectionSubject: { type: 'project', id: root.payload.projectId } });
      const project = state.projects.find(project => project.id === root.payload.projectId);
      if (!project || project.archivedAt || project.redirectedTo) return;
      // A root project is only the candidate for the child's own identity check.
      target = projectTarget(project, state.companies);
    }
  }
  if (!target.projectId && !target.companyId) return;
  const seed: FacebookAlbumSeed = { parent: input.parent, target, materialId: input.materialId, sourceVersionId: input.sourceVersionId, profile };
  await mutateState(state => { enqueueMetaAdvertiserAlbumInState(state, seed); }, { scope: {
    sourceIds: ['public-web-search'], materialIds: [seed.materialId], projectIds: target.projectId ? [target.projectId] : [],
    jobIds: [input.parent.id, `job-${sha256(facebookAlbumKey(seed)).slice(0, 40)}`,
      ...(typeof input.parent.payload.researchRequestId === 'string' ? [input.parent.payload.researchRequestId] : [])] } });
}
/** Revalidate the immutable ad witness before any album request; it grants no target identity. */
export async function facebookAlbumJobAllowed(job: DurableJob): Promise<boolean> {
  const value = job.payload.facebookAlbumProfile;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const profile = value as Record<string, unknown>;
  if (typeof profile.materialId !== 'string' || typeof profile.sourceVersionId !== 'string') return false;
  const state = await readState({ materialIds: [profile.materialId], ...(job.subject?.type === 'project' ? { projectIds: [job.subject.id] } : {}) });
  const project = job.subject?.type === 'project' ? state.projects.find(project => project.id === job.subject!.id) : undefined;
  if (job.subject?.type === 'project' && (!project || project.archivedAt || project.redirectedTo)) return false;
  const material = state.materials.find(material => material.id === profile.materialId && material.sourceId === 'meta-ads');
  const version = material?.versions.find(version => version.sourceVersionId === profile.sourceVersionId);
  const retained = version?.metadata?.advertiserProfile as Record<string, unknown> | undefined;
  const accepted = material?.links.some(link => link.confirmed && link.subject.type === job.subject?.type && link.subject.id === job.subject.id);
  return !!accepted && !!retained && version?.rawHash === profile.captureRawHash && job.payload.url === `${retained.profileUrl}photos`
    && ['pageId','profileId','profileUrl','nativeAdId','captureRawHash','provenance','pageIdProvenance'].every(key => canonicalJson(retained[key]) === canonicalJson(profile[key]));
}

/** Attribute only a native post and its own promotional passage through an already confirmed first-party website. */
async function sourceBackedSocialPromotion(normalized: NormalizedSourceRecord,capture: MaterialCapture,review: PageReviewResult,
  target?: SourceTarget): Promise<SocialPromotionProof | undefined> {
  if (!target?.projectId || capture.origin.contentType !== INSTAGRAM_POST_TYPE || review.status === 'unavailable') return;
  const names = new Set([target.projectName,...target.projectAliases??[]].filter((value):value is string=>!!value)
    .map(value=>projectSearchName(value).normalize('NFKC').toLowerCase()));
  const entities = review.entities.filter(entity=>['project','project_part'].includes(entity.kind)
    &&names.has(projectSearchName(entity.name).normalize('NFKC').toLowerCase()));
  const projectEvidence = entities.flatMap(entity=>entity.evidence).filter(proof=>materialEvidence(capture,proof));
  if (!projectEvidence.length) return;
  const entityIds = new Set(entities.map(entity=>entity.index));
  const offers = review.statements.filter(statement=>statement.kind==='offer'&&statement.subjectEntityIndices.some(index=>entityIds.has(index)));
  const projectStatements = review.statements.filter(statement=>
    (statement.kind==='status'||statement.kind==='event')&&statement.subjectEntityIndices.some(index=>entityIds.has(index)));
  const projectStatementBlocks = new Set(projectStatements.flatMap(statement=>statement.evidence)
    .filter(proof=>proof.kind==='block').map(proof=>proof.index));
  const promotionEvidence: CaptureEvidence[] = offers.length ? offers.flatMap(statement=>statement.evidence)
    : projectEvidence.filter(proof=>proof.kind==='block'&&projectStatementBlocks.has(proof.index));
  const publisher = capture.metadata.find(field=>field.key==='post:uploader'&&field.locator==='tool:gallery-dl:uploader'
    || field.key==='post:channel'&&field.locator==='tool:yt-dlp:channel'&&!/^\d+$/u.test(field.rawValue.replace(/^@/u,''))
    || field.key==='post:uploaderId'&&field.locator==='tool:yt-dlp:uploader_id'&&!/^\d+$/u.test(field.rawValue));
  const username = publisher?.rawValue.replace(/^@/u,'');
  if (!publisher || !username || !/^[A-Za-z0-9_.]{1,30}$/u.test(username)) return;
  const profileUrl = `https://instagram.com/${username.toLowerCase()}`;
  const presence = await loadTargetWebPresence(target);
  for (const source of presence.socialProfileSources??[]) {
    if (source.profile.platform!=='instagram'||source.profile.url.toLowerCase()!==profileUrl) continue;
    try {
      const retained = await readArchivedMaterialReview(source.pageReview);
      if (retained.capture.origin.rawHash!==source.rawHash||retained.capture.origin.sourceUrl!==source.profile.provenance.sourceUrl) continue;
      const link = retained.capture.links.find(link=>
        extractSocialProfiles([{url:link.resolvedUrl??link.rawUrl,text:link.text,locator:link.locator}],retained.capture.origin.sourceUrl)
          .some(profile=>profile.platform==='instagram'&&profile.url.toLowerCase()===profileUrl));
      if (!link) continue;
      const proof: SocialPromotionProof = {version:1,captureHash:capture.captureHash,rawHash:capture.origin.rawHash,
        scope:{projectId:target.projectId,partIds:[]},profileUrl,
        account:{subject:source.subject,sourceVersionId:source.sourceVersionId,rawHash:source.rawHash,
          provenance:{sourceUrl:retained.capture.origin.sourceUrl,locator:link.locator,quote:link.rawUrl}},
        publisher:{sourceUrl:capture.origin.sourceUrl,locator:publisher.locator,quote:publisher.rawValue},
        promotion:{kind:offers.length?'offer':'promotion',evidence:promotionEvidence},projectEvidence};
      const validated = validateSocialPromotionProof(review,{capture,scope:proof.scope,proof});
      if (validated) return validated;
    } catch { /* A missing or changed immutable website capture cannot establish publisher attribution. */ }
  }
  const nameKey=(value:string)=>projectSearchName(value).normalize('NFKC').toLowerCase();
  const targetProjectNames=new Set([target.projectName,...target.projectAliases??[]].filter((value):value is string=>!!value).map(nameKey).filter(Boolean));
  const targetCityNames=new Set(cityAliases(target.city).map(nameKey));
  const verifiedEvidence=(evidence:CaptureEvidence[],sourceCapture:MaterialCapture,sourceReview:PageReviewResult)=>
    evidence.filter(proof=>materialEvidence(sourceCapture,proof)
      &&(proof.kind!=='block'||sourceReview.coverage.blocks.find(block=>block.index===proof.index)?.status==='processed'));
  for (const candidate of presence.publisherProfileCandidates??[]) {
    if (candidate.profile.platform!=='instagram'||candidate.profile.url.toLowerCase()!==profileUrl
      ||candidate.projectId!==target.projectId||!targetProjectNames.size) continue;
    try {
      const landing=await readArchivedMaterialReview(candidate.landing.pageReview);
      const homepage=await readArchivedMaterialReview(candidate.homepage.pageReview);
      if (landing.pointer.rawHash!==candidate.landing.rawHash||landing.pointer.captureHash!==landing.capture.captureHash
        ||landing.pointer.retryable||!landing.pointer.modelObserved||landing.capture.origin.rawHash!==candidate.landing.rawHash
        ||landing.capture.origin.sourceUrl!==candidate.landing.sourceUrl||!landing.capture.origin.contentType.toLowerCase().startsWith('text/html')
        ||homepage.pointer.rawHash!==candidate.homepage.rawHash||homepage.pointer.captureHash!==homepage.capture.captureHash
        ||homepage.pointer.retryable||!homepage.pointer.modelObserved||homepage.capture.origin.rawHash!==candidate.homepage.rawHash
        ||homepage.capture.origin.sourceUrl!==candidate.homepage.sourceUrl||candidate.landing.destinationUrl!==candidate.homepage.sourceUrl) continue;
      // Map the canonical raw-HTML anchor ordinal to its node in this exact captured DOM.
      const candidateAnchor=/^html:a:(\d+)$/u.exec(candidate.landing.provenance.locator);
      const captureAnchors=landing.capture.links.filter(link=>/^html:(?:.* > )?a:nth-child\(\d+\)@href$/u.test(link.locator));
      const rootLink=candidateAnchor?captureAnchors[Number(candidateAnchor[1])]:undefined;
      if (!rootLink||rootLink.resolvedUrl!==candidate.homepage.sourceUrl||!rootLink.fetchAllowed
        ||candidate.landing.provenance.sourceUrl!==candidate.landing.sourceUrl
        ||candidate.landing.provenance.quote!==candidate.homepage.sourceUrl) continue;
      const postLandingProjectEntities=landing.review.entities.filter(entity=>entity.kind==='project'||entity.kind==='project_part');
      const projects=postLandingProjectEntities.filter(entity=>entity.kind==='project'&&targetProjectNames.has(nameKey(entity.name)));
      if (landing.review.status==='unavailable'||!landing.review.modelObserved||landing.review.material.kind!=='website'
        ||landing.review.material.subtype!=='real_estate_project_page'||postLandingProjectEntities.length!==1||projects.length!==1
        ||!landing.review.material.title||![...targetProjectNames].some(name=>nameKey(landing.review.material.title!).includes(name))) continue;
      const project=projects[0]!;
      if (!project.city||target.city&&!cityAliases(project.city).some(city=>targetCityNames.has(nameKey(city)))) continue;
      const landingPublisher=landing.review.material.publisher;
      if (!landingPublisher) continue;
      const companies=landing.review.entities.filter(entity=>entity.kind==='company'&&nameKey(entity.name)===nameKey(landingPublisher.name));
      if (companies.length!==1) continue;
      const company=companies[0]!;
      const landingProjectEvidence=verifiedEvidence(project.evidence,landing.capture,landing.review);
      const publisherEvidence=verifiedEvidence([...company.evidence,...landingPublisher.evidence],landing.capture,landing.review);
      const offerStatements=landing.review.statements.filter(statement=>statement.kind==='offer'
        &&statement.subjectEntityIndices.includes(company.index)&&statement.objectEntityIndices.includes(project.index));
      const offerEvidence=verifiedEvidence(offerStatements.flatMap(statement=>statement.evidence),landing.capture,landing.review);
      const sourceLink=landing.review.links.some(link=>link.relation==='primary_source'&&link.entityIndices.includes(company.index)
        &&link.entityIndices.includes(project.index)&&verifiedEvidence(link.evidence,landing.capture,landing.review)
          .some(proof=>proof.kind==='block'&&offerEvidence.some(offer=>offer.kind==='block'&&offer.index===proof.index)));
      if (!landingProjectEvidence.length||!publisherEvidence.length||!offerEvidence.length||!sourceLink
        ||!landingProjectEvidence.some(projectProof=>projectProof.kind==='block'
          &&offerEvidence.some(offer=>offer.kind==='block'&&offer.index===projectProof.index)
          &&publisherEvidence.some(publisherProof=>publisherProof.kind==='block'&&publisherProof.index===projectProof.index))) continue;
      const homepagePublisher=homepage.review.material.publisher;
      if (homepage.review.status==='unavailable'||!homepage.review.modelObserved||homepage.review.material.kind!=='company_website'
        ||homepage.review.material.subtype!=='homepage'||!homepagePublisher
        ||nameKey(homepagePublisher.name)!==nameKey(landingPublisher.name)) continue;
      const homepageCompanyEntities=homepage.review.entities.filter(entity=>entity.kind==='company'
        &&nameKey(entity.name)===nameKey(landingPublisher.name));
      const homepagePublisherEvidence=verifiedEvidence(homepagePublisher.evidence,homepage.capture,homepage.review);
      const homepageCompanyEvidence=verifiedEvidence(homepageCompanyEntities[0]?.evidence??[],homepage.capture,homepage.review);
      // These homepage facts may be on separate processed blocks; the immutable page and exact profile link are bound below.
      if (homepageCompanyEntities.length!==1||!homepagePublisherEvidence.length||!homepageCompanyEvidence.length) continue;
      const homepageProfiles=extractSocialProfiles(homepage.capture.links.map(link=>({
        url:link.resolvedUrl??link.rawUrl,text:link.text,locator:link.locator
      })),homepage.capture.origin.sourceUrl);
      // Bind the retained raw anchor ordinal to its unique node in this exact captured homepage.
      const homepageProfileAnchor=/^html:a:(\d+)$/u.exec(candidate.homepage.profileProvenance.locator);
      const homepageCaptureAnchors=homepage.capture.links.filter(link=>/^html:(?:.* > )?a:nth-child\(\d+\)@href$/u.test(link.locator));
      const mappedHomepageProfile=homepageProfileAnchor?homepageCaptureAnchors[Number(homepageProfileAnchor[1])]:undefined;
      const exactProfile=homepageProfiles.find(profile=>profile.platform==='instagram'&&profile.url.toLowerCase()===profileUrl
        &&mappedHomepageProfile?.fetchAllowed===true
        &&profile.provenance.locator===mappedHomepageProfile.locator
        &&mappedHomepageProfile.resolvedUrl!==undefined
        &&mappedHomepageProfile.text===candidate.homepage.profileProvenance.quote
        &&profile.provenance.quote===candidate.homepage.profileProvenance.quote
        &&profile.provenance.sourceUrl===candidate.homepage.profileProvenance.sourceUrl);
      const profileQuote=exactProfile?.provenance.quote;
      const landingQuote=candidate.landing.provenance.quote;
      if (!exactProfile||!profileQuote||!landingQuote) continue;
      const profileLink={...candidate.homepage.profileProvenance,quote:profileQuote};
      const rootLinkProvenance={...candidate.landing.provenance,quote:landingQuote};
      const proof:SocialPromotionProof={version:1,captureHash:capture.captureHash,rawHash:capture.origin.rawHash,
        scope:{projectId:target.projectId,partIds:[]},profileUrl,
        account:{subject:{type:'project',id:target.projectId},sourceVersionId:candidate.homepage.sourceVersionId,
          rawHash:candidate.homepage.rawHash,provenance:profileLink},
        publisher:{sourceUrl:capture.origin.sourceUrl,locator:publisher.locator,quote:publisher.rawValue},
        promotion:{kind:offers.length?'offer':'promotion',evidence:promotionEvidence},projectEvidence,
        publisherCandidate:{projectId:target.projectId,
          landing:{materialId:candidate.landing.materialId,materialVersionId:candidate.landing.materialVersionId,
            sourceVersionId:candidate.landing.sourceVersionId,rawHash:candidate.landing.rawHash,
            captureHash:landing.capture.captureHash,reviewSha256:landing.pointer.sha256,reviewFingerprint:landing.pointer.fingerprint,
            sourceUrl:candidate.landing.sourceUrl,rootLink:rootLinkProvenance,
            confirmedProjectLink:candidate.landing.confirmedProjectLink,
            classification:{kind:'website',subtype:'real_estate_project_page',projectName:project.name,city:project.city,
              publisherName:landingPublisher.name,projectEvidence:landingProjectEvidence,publisherEvidence,offerEvidence}},
          homepage:{materialId:candidate.homepage.materialId,materialVersionId:candidate.homepage.materialVersionId,
            sourceVersionId:candidate.homepage.sourceVersionId,rawHash:candidate.homepage.rawHash,
            captureHash:homepage.capture.captureHash,reviewSha256:homepage.pointer.sha256,reviewFingerprint:homepage.pointer.fingerprint,
            sourceUrl:candidate.homepage.sourceUrl,kind:'company_website',subtype:'homepage',
            publisherName:homepagePublisher.name,publisherEvidence:[...homepagePublisherEvidence,...homepageCompanyEvidence],
            profileUrl:exactProfile.url,profileLink}}};
      const validated=validateSocialPromotionProof(review,{capture,scope:proof.scope,proof});
      if (validated) return validated;
    } catch { /* A changed or incomplete retained chain cannot establish publisher attribution. */ }
  }
}

/** Capture and persist a baseline first; durable extract jobs perform deferred semantics against the same acquired bytes. */
export async function processCollectedMaterial<T>(input: {
  source: Source; context: ConnectorContext; normalized: NormalizedSourceRecord; document?: FetchedDocument;
  extraction?: DocumentExtraction; target?: SourceTarget; deferSemantics?: boolean; relevanceOnly?: boolean; confirmedOnly?: boolean; requireTargetRelevance?: boolean; persist: (normalized: NormalizedSourceRecord, associationOnly: boolean) => Promise<T>;
}): Promise<{ saved: T; capture?: MaterialCapture; review?: PageReviewResult; associationOnly: boolean; attachments: SourceRecord[] }> {
  const { source, context, normalized, document, target } = input;
  normalized.metadata.materialReadingPending = false;
  delete normalized.metadata.socialPromotionProof;
  const mediaType = document?.contentType.split(';', 1)[0]?.trim().toLowerCase();
  const nativeAd = normalized.sourceId === 'meta-ads' && normalized.metadata.transport === 'meta-ready-collector'
    || normalized.sourceId === 'google-ads' && normalized.metadata.transport === 'google-native-http';
  if (!nativeAd && mediaType !== INSTAGRAM_POST_TYPE && (mediaType === 'application/json' || mediaType === 'text/json' || mediaType?.endsWith('+json'))) {
    normalized.metadata.originContentType = document!.contentType;
    normalized.metadata.materialReadingApplicable = false;
    normalized.metadata.pageReview = null;
    delete normalized.metadata.materialInputStorageKey;
    return { saved: await input.persist(normalized, !!input.relevanceOnly), associationOnly: !!input.relevanceOnly, attachments: [] };
  }
  normalized.metadata.materialReadingApplicable = true;
  if (!document) {
    // A normalized projection is not acquired publisher bytes and must never masquerade as a full capture.
    delete normalized.metadata.pageReview;
    normalized.metadata.materialCaptureStatus = 'unavailable';
    normalized.identity = { status: 'ambiguous', method: 'programmatic', subject: null, evidence: [], reasons: ['Оригинальные байты материала не получены; полный смысловой разбор не выполнялся.'] };
    normalized.identityChecks = {};
    if (normalized.extractionStatus === 'ready') normalized.extractionStatus = 'partial';
    normalized.warnings.push('MATERIAL_ORIGINAL_UNAVAILABLE: сохранено только наблюдение адаптера, не полный захват оригинала.');
    return { saved: await input.persist(normalized, !!input.relevanceOnly), associationOnly: !!input.relevanceOnly, attachments: [] };
  }
  const previousMaterialRelevance = normalized.metadata.materialRelevance;
  delete normalized.metadata.materialRelevance;
  delete normalized.metadata.materialRelevanceError;
  // Old retained captures can contain only the first pages. Reuse the ordinary
  // deterministic extractor before any negative decision, not a first-page guess.
  if (target && hasPdfSignature(document.body) && !input.deferSemantics
    && normalized.extractionStatus !== 'ready' && source.config.aiUse === true
    && normalized.metadata.aiUsePermitted !== false) {
    try {
      const extracted = await extractDocument({ bytes: document.body, mediaType: 'application/pdf',
        documentMaxBytes: document.body.length, signal: context.signal,
        limits: { maxPages: 500, maxTextCharacters: RELEVANCE_LIMITS.maxMaterialCharacters, timeoutMs: 30_000 } });
      if (extracted.status === 'ready') {
        input.extraction = extracted;
        normalized.text = extracted.text; normalized.pages = extracted.pages;
        normalized.extractionStatus = extracted.status; normalized.parserVersion = extracted.parserVersion;
        normalized.warnings = [...new Set([...normalized.warnings.filter(warning => !/^PDF has \d+ pages; only the first \d+ were extracted$/u.test(warning)), ...extracted.warnings])];
        normalized.metadata.needsOcrPages = [];
      }
    } catch { context.signal?.throwIfAborted(); /* Incomplete extraction cannot support a negative verdict. */ }
  }
  // Bind prepared pages to the provenance retained in the retry snapshot. The
  // transient extraction's parser/status/warnings omit adapter normalization.
  const captureExtraction = input.extraction ? { ...input.extraction, parserVersion: normalized.parserVersion,
    status: normalized.extractionStatus, warnings: normalized.warnings } : undefined;
  // A prepared PDF extraction may stay partial after OCR (for example, low
  // confidence) while still resolving its pending pages. Keep the persisted
  // OCR state aligned with the pages used to build this exact capture.
  if (input.extraction && hasPdfSignature(document.body)) {
    normalized.metadata.needsOcrPages = input.extraction.needsOcrPages;
  }
  const capture = await buildMaterialCapture({ document, normalized, extraction: captureExtraction });
  if (capture.origin.rawHash !== normalized.rawHash) throw new Error('MATERIAL_CAPTURE_RAW_HASH_MISMATCH');
  const visualDocument = hasPdfSignature(document.body)
    ? { bytes: document.body, pageCount: Math.max(1, (input.extraction?.pages ?? normalized.pages).length) }
    : undefined;
  // Retention precedes the paid model call, including for unlinked/unreadable material.
  if (document.body.length) await storage.put(document.body, 'private', visualDocument ? { documentMaxBytes: document.body.length } : undefined);
  await storage.put(Buffer.from(JSON.stringify(capture), 'utf8'), 'private');
  normalized.metadata.materialRelevance = previousMaterialRelevance;
  const retainedRelevance = confirmedMaterialRelevance({ normalized, target, captureHash: capture.captureHash, capture });
  let relevance = rejectedMaterialRelevance({ capture, normalized, target });
  if (!retainedRelevance && !relevance) delete normalized.metadata.materialRelevance;
  // Resolve an already validated exact-capture reading before asking the short
  // matcher again. Identity is still re-established from its evidence below.
  let review: PageReviewResult | undefined;
  // A target-local rejection must not erase a reusable full reading on replay.
  if (normalized.metadata.pageReview) {
    try {
      const value = normalized.metadata.pageReview as Record<string, unknown>;
      if (typeof value.storageKey === 'string') {
        review = validateStoredPageReview({ capture }, (await readArchivedMaterialReview(value)).review);
      } else {
        const { sourceUrl: _sourceUrl, rawHash: _rawHash, provenance: _provenance, ...semantic } = value;
        review = validateStoredPageReview({ capture }, semantic);
      }
    }
    catch { /* Target-bound or changed capture metadata cannot supply semantic evidence. */ }
  }
  if (!relevance && (!review || !canReusePageReview(review, capture))) review = await findReusableMaterialReview(normalized, capture);
  const nativeIdentity = normalized.identity?.status === 'matched' && normalized.identity.method === 'programmatic'
    && normalized.identity.subject?.id === (target?.projectId ?? target?.companyId)
    && (normalized.metadata.nativeIdentityVerified === true || normalized.metadata.researchNativeIdentityConfirmed === true);
  if (target && !retainedRelevance && !relevance && (!nativeIdentity || input.requireTargetRelevance === true) && source.config.aiUse === true
    && normalized.metadata.aiUsePermitted !== false
    && (!input.relevanceOnly || !review || !canReusePageReview(review, capture))
    && (capture.text.trim().length >= 80 || normalized.metadata.residentSubmission === true && capture.text.trim().length > 0)
    && (input.relevanceOnly || visualDocument && !input.deferSemantics
      && capture.completeness.text === 'complete' && !capture.completeness.missingPages.length && !materialHasTargetSupport(capture, target))) {
    const candidate = { ...normalized, text: capture.text,
      identity: { status: 'ambiguous' as const, method: 'programmatic' as const, subject: null, evidence: [],
        reasons: ['Принадлежность определяется до подробного разбора документа.'] },
      metadata: { ...normalized.metadata, textOrigin: capture.origin.textOrigin } };
    // A bounded prefix cannot establish that later pages contain no relevant subject.
    if (input.relevanceOnly || prepareIdentityInput(candidate, target, RELEVANCE_LIMITS).source.textComplete) {
      try {
        const signal = input.relevanceOnly
          ? AbortSignal.any([...(context.signal ? [context.signal] : []), AbortSignal.timeout(20_000)]) : context.signal;
        const decision = await materialRelevanceMatcher.run(candidate, target, signal, RELEVANCE_LIMITS);
        normalized.metadata.materialRelevance = { captureHash: capture.captureHash,
          targetHash: sha256(canonicalJson(target)), decision };
      } catch (error) {
        context.signal?.throwIfAborted();
        if (input.relevanceOnly) normalized.metadata.materialRelevanceError = error instanceof Error ? error.message : 'Сопоставление материала не завершено';
      }
    }
  }
  relevance = rejectedMaterialRelevance({ capture, normalized, target });
  if (relevance && (!review || !canReusePageReview(review, capture)))
    review = unavailablePageReview({ capture }, 'Подробный разбор не выполнялся: сопоставление извлечённого текста установило явную постороннюю принадлежность. Оригинал сохранён.');
  if (!relevance && (!review || !canReusePageReview(review, capture))) {
    if (source.config.aiUse !== true || normalized.metadata.aiUsePermitted === false) {
      review = unavailablePageReview({ capture }, 'Семантическое извлечение недоступно: разрешение источника на ИИ отсутствует.');
    } else if (input.confirmedOnly && (!nativeIdentity || input.requireTargetRelevance === true) && !confirmedMaterialRelevance({ normalized,target,captureHash: capture.captureHash,capture })) {
      normalized.metadata.materialRelevanceError ??= 'Недостаточно данных для подтверждения принадлежности материала. Оригинал сохранён; подробный разбор не запускался.';
      review = unavailablePageReview({ capture },String(normalized.metadata.materialRelevanceError));
    } else if (input.deferSemantics || input.relevanceOnly) {
      normalized.metadata.materialReadingPending = true;
      review = unavailablePageReview({ capture }, 'Оригинал сохранён; смысловой разбор продолжится отдельным заданием извлечения.');
    } else if (!capture.blocks.length && !visualDocument) {
      review = unavailablePageReview({ capture }, 'Читаемый текст оригинала пока отсутствует; требуется извлечение или OCR.');
    } else {
      try { review = validateStoredPageReview({ capture }, await (context.extractMaterial ?? materialParser.run)({ capture, ...(visualDocument ? { document: visualDocument } : {}), signal: context.signal })); }
      catch { context.signal?.throwIfAborted(); review = unavailablePageReview({ capture }, 'Семантическое извлечение не завершилось; оригинал и полный capture сохранены для повторного разбора.'); }
    }
  }
  if (!review) throw new Error('MATERIAL_REVIEW_OUTCOME_MISSING');
  // A reusable semantic archive is already a full reading; re-establish this
  // target's identity below, then save/finalize it rather than requeueing a quick phase.
  const associationOnly = input.relevanceOnly === true && !canReusePageReview(review, capture);
  // Publish only a proof derived from this exact review/capture and the retained
  // target-owned publisher chain. Identity resolution validates it before use.
  if (!input.deferSemantics&&!associationOnly) {
    const proof = await sourceBackedSocialPromotion(normalized,capture,review,target);
    if (proof) normalized.metadata.socialPromotionProof = proof;
  }
  context.signal?.throwIfAborted();
  const candidates = await loadMaterialIdentityCandidates(capture, review, normalized, target);
  const projectLocationWitnesses = await loadProjectLocationWitnesses(target);
  const targetProject = candidates.projects.find(project => project.id === target?.projectId);
  const imageInput = { capture, normalized, target, project: targetProject };
  const imageContext = source.config.aiUse === true ? nativeAdvertisementImageContext(imageInput) : undefined;
  if (imageContext) {
    normalized.metadata.materialRelevance = previousMaterialRelevance;
    const retained = await findNativeAdvertisementImageReview(imageInput);
    if (retained) normalized.metadata.materialRelevance = retained;
    else delete normalized.metadata.materialRelevance;
  }
  let resolved = resolveMaterialIdentities({ capture, review, normalized, target, projectLocationWitnesses, ...candidates });
  if (imageContext && !input.deferSemantics && !associationOnly && resolved.identity.status !== 'matched' && !nativeAdvertisementImageReview(imageInput)) {
    try {
      let bytes: Uint8Array;
      try { bytes = await storage.get(`private/${imageContext.sha256.slice(0, 2)}/${imageContext.sha256}`); }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || !context.http) throw error;
        const fetched = await context.http.request(imageContext.candidate.url, { signal: context.signal,
          acceptedMediaTypes: ['image/png', 'image/jpeg', 'image/webp'],
          limits: { maxBytes: 2 * 1024 * 1024, maxRedirects: 0, timeoutMs: 20_000 } });
        if (fetched.access.status !== 'available' || !fetched.document || fetched.redirect
          || fetched.document.url !== imageContext.candidate.url) throw new Error('Native advertisement image bytes unavailable');
        bytes = fetched.document.body;
      }
      if (!bytes.length || bytes.length > 2 * 1024 * 1024 || sha256(bytes) !== imageContext.sha256) throw new Error('Native advertisement image SHA mismatch');
      await storage.put(bytes, 'private');
      const prepared = await prepareImageForReview(bytes, context.signal);
      const result = await nativeAdvertisementImageReviewer.run({ image: { bytes: prepared.bytes, mediaType: prepared.mediaType },
        project: imageContext.project, origin: { sourceId: normalized.sourceId, sourceUrl: normalized.url,
          placement: 'advertisement', identityStatus: 'ambiguous', nativeProjectGallery: false }, references: [] }, context.signal);
      normalized.metadata.materialRelevance = { captureHash: capture.captureHash, targetHash: sha256(canonicalJson(target)),
        decision: { status: result.verdict.relevance === 'unrelated' ? 'unrelated' : 'ambiguous', subject: null, method: 'model',
          evidence: [{ sourceUrl: capture.origin.sourceUrl, locator: `${imageContext.image.locator}:sha256:${imageContext.sha256}` }],
          reasons: [result.verdict.reason] },
        image: { index: imageContext.image.index, sha256: imageContext.sha256, contextHash: imageContext.contextHash, result } };
      // Reuse the ordinary consumer; a visual 'project' result is not positive identity evidence.
      resolved = resolveMaterialIdentities({ capture, review, normalized, target, projectLocationWitnesses, ...candidates });
    } catch (error) {
      context.signal?.throwIfAborted();
      normalized.warnings.push(`NATIVE_AD_IMAGE_ASSOCIATION_UNAVAILABLE: ${error instanceof Error ? error.message : 'image review failed'}`);
    }
  }
  normalized.identity = resolved.identity;
  normalized.identityChecks = resolved.checks;
  const targetProjectMatch = resolved.identity.status === 'matched' && resolved.identity.subject?.type === 'project'
    && resolved.identity.subject.id === target?.projectId;
  if (normalized.metadata.socialPromotionProof && !targetProjectMatch) delete normalized.metadata.socialPromotionProof;
  const nativeCatalogueCard = isNativeHousingCatalogueCard(normalized.url, normalized.metadata.nativeCatalogue);
  normalized.kind = krishaHousingPageKind(normalized.url) === 'catalogue' || nativeCatalogueCard ? 'project' : reviewedMaterialKind(review,normalized.kind,target?.projectId
    ? {capture,scope:{projectId:target.projectId,partIds:[]},proof:normalized.metadata.socialPromotionProof}:undefined);
  // Reuse the mandatory reading's title; the source filename and original bytes stay unchanged.
  if (visualDocument && review.status !== 'unavailable' && review.material.title?.trim()) {
    normalized.title = redactSensitiveText(review.material.title.trim(), []);
  }
  projectMaterialDates(normalized, capture, review);
  projectMaterialImages(normalized, capture, review, target);
  normalized.metadata.pageReview = await archiveMaterialReview(capture, review);
  const retryInput = { ...normalized, metadata: { ...normalized.metadata } };
  delete retryInput.metadata.materialInputStorageKey;
  normalized.metadata.materialInputStorageKey = (await storage.put(Buffer.from(JSON.stringify(retryInput), 'utf8'), 'private')).key;
  // Semantic statements are claims, not structured deadlines, participant roles or risk facts.
  const saved = await input.persist(normalized, associationOnly);
  const attachments = collectedMaterialAttachments(source, capture, review, normalized, target);
  return { saved, capture, review, associationOnly, attachments };
}

/** The model selects observed resources; existing image jobs still download and visually verify them. */
function projectMaterialImages(normalized: NormalizedSourceRecord, capture: MaterialCapture, review: PageReviewResult, target?: SourceTarget): void {
  if (!target?.projectName || review.status === 'unavailable' ||
    !capture.origin.contentType.includes('html') && capture.origin.contentType !== INSTAGRAM_POST_TYPE) return;
  const nameKey = (name: string) => projectSearchName(name).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const names = new Set([target.projectName, ...(target.projectAliases ?? [])].map(nameKey));
  const entities = new Set(review.entities.filter(entity => ['project', 'project_part'].includes(entity.kind) && names.has(nameKey(entity.name))).map(entity => entity.index));
  const candidates = normalized.imageCandidates ?? [];
  const candidatesByUrl = new Map(candidates.map(candidate => [candidate.url, candidate]));
  const images = new Map(capture.images.map(image => [image.index, image]));
  for (const selected of review.images) {
    if (!selected.entityIndices.some(index => entities.has(index)) || /logo|icon|tracking|avatar|navigation|advertisement|unrelated|^unknown$|^other$/iu.test(selected.role)) continue;
    const image = images.get(selected.imageIndex);
    if (!image) continue;
    const lazy = image.candidates.some(resource => resource.origin === 'lazy' && resource.resolvedUrl);
    for (const [index, resource] of image.candidates.entries()) {
      if (lazy && resource.origin !== 'lazy') continue;
      const url = resource.resolvedUrl ? safeUrl(resource.resolvedUrl, capture.origin.sourceUrl) : null;
      if (!url) continue;
      const existing = candidatesByUrl.get(url);
      const placement = selected.role === 'project_gallery' ? 'project_gallery' : 'article';
      if (existing) {
        if (placement === 'project_gallery' && ['article', 'unknown'].includes(existing.placement)) existing.placement = placement;
        continue;
      }
      const candidate: NonNullable<NormalizedSourceRecord['imageCandidates']>[number] = { url, placement,
        provenance: { sourceUrl: capture.origin.sourceUrl, locator: `${image.locator}:candidate:${index}`, quote: resource.rawUrl },
        ...(image.alt ? { alt: image.alt } : {}), ...(image.caption ? { caption: image.caption } : {}),
        ...(image.width ? { width: image.width } : {}), ...(image.height ? { height: image.height } : {}) };
      candidates.push(candidate);
      candidatesByUrl.set(url, candidate);
    }
  }
  normalized.imageCandidates = candidates;
}

/** Only captured document destinations, one bounded hop; each child must establish its own identity. */
function collectedMaterialAttachments(source: Source, capture: MaterialCapture, review: PageReviewResult,
  normalized: NormalizedSourceRecord, target?: SourceTarget): SourceRecord[] {
  if (!target || normalized.identity?.status !== 'matched' || !capture.origin.contentType.includes('html')) return [];
  const semanticDocuments = new Set(review.links.filter(link => link.relation === 'document').map(link => link.linkIndex));
  const attachments = new Set(capture.attachments.flatMap(attachment => attachment.linkIndices));
  const result: SourceRecord[] = [];
  const seen = new Set<string>();
  const maximum = Math.min(8, source.schedule.maxRequestsPerRun);
  for (const link of capture.links) {
    const url = link.fetchAllowed && link.resolvedUrl ? safeUrl(link.resolvedUrl, capture.origin.sourceUrl) : null;
    if (!url || isServiceNavigationLink(url, link.text) || url === canonicalUrl(capture.origin.sourceUrl) || seen.has(url) ||
      !semanticDocuments.has(link.index) && !attachments.has(link.index) && !isDocumentFileLink(url)) continue;
    seen.add(url);
    result.push({ externalId: sha256(url), url, title: link.text || undefined, kind: 'document',
      data: { target, materialContinuation: true, discoveredOn: capture.origin.sourceUrl, linkLocator: link.locator, linkText: link.text,
        linkRelation: 'document', parentCaptureHash: capture.captureHash, parentRawHash: capture.origin.rawHash,
        provenance: { sourceUrl: capture.origin.sourceUrl, locator: link.locator, ...(link.text ? { quote: link.text } : {}) } } });
    if (result.length >= maximum) break;
  }
  return result;
}

/** Only source-labelled dates of this material; events/plans never become project deadlines. */
export function projectMaterialDates(normalized: NormalizedSourceRecord, capture: MaterialCapture, review: PageReviewResult): void {
  const kinds: Record<string, string> = { published: 'published_at', modified: 'source_modified_at', issued: 'issued_at' };
  const labels: Record<string, RegExp> = {
    published: /опубликован|публикаци|published|datepublished|publication/iu,
    modified: /обновлен|обновлён|изменен|изменён|modified|updated|datemodified/iu,
    issued: /дата\s+(?:выдачи|документа|издания)|issued|dateissued/iu,
  };
  for (const role of ['published', 'modified', 'issued']) {
    const candidates: NormalizedSourceRecord['dates'] = [];
    for (const date of review.dates) {
      if (date.role !== role || !date.value || date.end !== null || date.precision === 'interval' || date.precision === 'unknown') continue;
      // A cited document/entity owns its own date, not the surrounding article.
      if (review.statements.some(statement => statement.dateIndices.includes(date.index)
        && (statement.subjectEntityIndices.length || statement.objectEntityIndices.length))) continue;
      const evidence = date.evidence.find(proof => {
        if (!materialEvidence(capture, proof)) return false;
        if (proof.kind === 'metadata') {
          const field = capture.metadata.find(field => field.index === proof.index);
          return !!field && labels[role]!.test(field.key);
        }
        const block = capture.blocks.find(block => block.index === proof.index);
        const processed = review.coverage.blocks.some(entry => entry.index === proof.index && entry.status === 'processed');
        const ownGroup = review.contentGroups.some(group => group.blockIndices.includes(proof.index)
          && /^(?:publication_metadata|document_header|article_header|material_metadata)$/iu.test(group.role));
        return processed && !!block && (ownGroup || labels[role]!.test(capture.text.slice(block.start, block.end)));
      });
      if (!evidence) continue;
      candidates.push({ kind: kinds[role]!, value: date.value, precision: date.precision, timeZone: date.timezone,
        provenance: materialEvidence(capture, evidence)! });
    }
    if (!candidates.length) continue;
    const values = new Set(candidates.map(date => `${date.value}:${date.precision}:${date.timeZone ?? ''}`));
    const existing = normalized.dates.filter(date => date.kind === kinds[role]);
    const conflict = values.size > 1 || existing.some(date => !values.has(`${date.value}:${date.precision}:${date.timeZone ?? ''}`));
    if (conflict) {
      const warning = `MATERIAL_DATE_CONFLICT:${role}: разные даты источника сохранены в приватном разборе; существующая дата адаптера не заменена.`;
      if (!normalized.warnings.includes(warning)) normalized.warnings.push(warning);
      continue;
    }
    if (!existing.length) normalized.dates.push(candidates[0]!);
  }
}
