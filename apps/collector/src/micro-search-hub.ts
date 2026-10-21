import type { Region, Source } from '../../../packages/domain/src/index.js';
import type { Storage } from '../../../packages/db/src/storage.js';
import type { ConnectorContext, DiscoveryResult, FetchResult, FetchedDocument, NormalizedSourceRecord, Provenance, SourceAccess, SourceDate, SourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import { getAdapter } from '../../../packages/connectors/src/registry.js';
import { searchIndex } from '../../../packages/connectors/src/adapters/public-web.js';
import { buildMaterialCapture } from '../../../packages/connectors/src/material-capture.js';
import { canonicalUrl, normalizeText, sha256 } from '../../../packages/connectors/src/hash.js';
import { projectSearchName, cityAliases } from '../../../packages/connectors/src/entity-match.js';
import { createConnectorContext } from './context.js';

type Provider = Parameters<typeof searchIndex>[0];
export type Proof = Provenance & { rawHash: string; captureKey: string };
export type Scope =
  | { kind: 'project'; identityKey: string }
  | { kind: 'building'; identityKey: string; buildingKeys: string[] }
  | { kind: 'unallocated_part'; identityKey: string; label: string }
  | { kind: 'company'; name: string }
  | { kind: 'unresolved'; candidateKeys: string[] };
export type IdentityLevel = 'brand' | 'exact';
export type IdentityCandidate = { key: string; fullName: string; aliases: string[]; city: string; address: string | null; native: { sourceId: string; id: string; url: string }[]; proof: Proof[]; relationToRequest: 'exact' | 'variant_candidate' };
export type Identity = { status: 'resolved' | 'ambiguous' | 'unresolved'; level: IdentityLevel | null; requested: { name: string; city: string }; canonicalKey: string | null; candidates: IdentityCandidate[]; reasons: string[] };
export type Observation = { field: string; value: string | number | boolean; scope: Scope; date: SourceDate | null; proof: Proof[] };
export type Building = { key: string; identityKey: string; sourceId: string; sourceProjectId: string; sourcePartId: string; label: string; address: string | null; targetRelation: 'supported' | 'candidate'; observations: Observation[]; sameAs: { buildingKey: string; proof: Proof[] }[] };
export type DiscoveryPath = { sourceId: string; provider: string | null; query: string | null; indexUrl: string | null; locator: string; discoveredAt: string; parentMaterialKey: string | null };
export type AcquiredMaterial = {
  key: string; sourceId: string; externalId: string; requestedUrl: string; canonicalUrl: string;
  rawHash: string; contentHash: string | null; rawKey: string; documentKey: string;
  normalizedKey: string | null; captureKey: string | null; originalKind: 'http_document' | 'tool_snapshot';
  state: 'saved_raw' | 'ready' | 'partial' | 'unreadable'; scope: Scope;
  admission: { matches: ('project' | 'developer' | 'address')[]; relation: 'candidate' | 'supported' | 'contradicted'; reasons: string[] };
  paths: DiscoveryPath[]; observations: Observation[]; duplicateOf: string | null; limitations: string[];
};
export type Work = {
  key: string; lane: 'discover' | 'fetch' | 'normalize'; family: string; priority: 'identity' | 'dependent' | 'ordinary' | 'unclear';
  sourceId: string; target: SourceTarget;
  input: { query?: string; provider?: Provider; cursor?: string; record?: Omit<SourceRecord, 'document'>;
    url?: string; parentMaterialKey?: string; rawKey?: string; documentKey?: string };
  notBefore: string;
};
export type Attempt = {
  taskKey: string; sourceId: string; provider: string | null; query: string | null; access: SourceAccess;
  continuation: string | null; complete: boolean; queuedAt: string; startedAt: string; finishedAt: string;
  timingMs: { waiting: number; fetch: number; normalize: number; save: number };
};
export type ExcludedFinding = { key: string; url: string; reason: 'primary_sports_goods'; observation: { sourceUrl: string; locator: string; quote: string; origin: 'search_index' | 'publisher' }; reference: { provider: string; indexUrl: string | null; locator: string; query: string; title: string; description: string; discoveredAt: string } | null; paths: DiscoveryPath[]; state: 'excluded' | 'reopened' };
export type HubResult = { version: 1; runId: string; startedAt: string; acquisitionCutoffAt: string; endToEndDeadlineAt: string; checkpointAt: string; firstUsefulAt: Partial<Record<'identity' | 'catalog' | 'sale' | 'site' | 'social' | 'ads' | 'news' | 'developer', string>>; state: 'running' | 'complete' | 'partial' | 'cancelled' | 'storage_error'; identity: Identity; buildings: Building[]; materials: AcquiredMaterial[]; excludedFindings: ExcludedFinding[]; attempts: Attempt[]; pending: Work[]; analysis: 'not_requested'; limitations: string[] };
export interface RunMicroSearchHubInput { name: string; city: string; region: Region; sources: Source[]; storage: Storage; signal: AbortSignal; runId: string; startedAt: string; acquisitionCutoffAt: string; endToEndDeadlineAt: string }
type Mismatch = { reason: ExcludedFinding['reason']; observation: ExcludedFinding['observation'] };
const housingContextPattern = /жил(?:ой|ая|ое|ые)|жк(?![\p{L}\p{N}])|residential|apartments?|дольщик|разрешени|строит|стройк|кезек|очеред/iu;
const obviousMismatch = (input: {
  target: SourceTarget;
  title: { text: string; lead?: string; sourceUrl: string; locator: string };
  origin: ExcludedFinding['observation']['origin'];
  protectedRelation: boolean;
}): Mismatch | null => {
  if (input.protectedRelation) return null;
  const name = cleanName(input.target.projectName ?? '');
  const title = normalizeText(input.title.text).toLowerCase();
  const lead = input.title.lead ?? '';
  const context = normalizeText(`${input.title.text} ${lead}`).toLowerCase();
  const tail = name && title.startsWith(`${name} `) ? title.slice(name.length).trim() : '';
  const targetNamedInTitle = !!input.target.projectName
    && contextMentionsExactName(title, input.target.projectName);
  const sportsCommerce = /\b(?:baseball|softball|fastpitch|slowpitch|archery)\b/iu.test(context)
    && /\b(?:store|shop|gloves?|gear|equipment|arrows?|shafts?)\b/iu.test(context);
  const sportsCompanyProfile = /\b(?:sports?|sporting)\b.{0,60}\b(?:equipment|goods)\s+(?:company|manufacturer|corporation|firm)\b/iu.test(context);
  if (/^(?:baseball\s*(?:&|and)\s*softball\b.*\b(?:store|equipment)|archery\b.*\b(?:arrows|shafts)|(?:бейсбольн\S*|стрел\S*).*?(?:магазин|снаряжени|инвентар))/iu.test(tail)
    || targetNamedInTitle && (sportsCommerce || /\bwikipedia\b/iu.test(title) && sportsCompanyProfile)) {
    return { reason: 'primary_sports_goods', observation: {
      sourceUrl: input.title.sourceUrl, locator: input.title.locator,
      quote: lead ? `${input.title.text}\n${lead}` : input.title.text, origin: input.origin,
    } };
  }
  return null;
};
const cleanName = (value: string) => normalizeText(projectSearchName(value)).toLowerCase();
const comparableCity = (value: string) => value.replace(/^(?:г\.|қ\.)\s*/iu, '').replace(/\s+(?:қ\.|қаласы|город)$/iu, '').trim();
const nameRelation = (own: string, requested: string): IdentityCandidate['relationToRequest'] | null => {
  const a = cleanName(own), b = cleanName(requested);
  if (a === b) return 'exact';
  const suffix = a.startsWith(`${b} `) ? a.slice(b.length).trim() : '';
  return /^(?:[-–—]\s*)?\d+(?:\s*(?:очередь|этап|кезек))?$/u.test(suffix) ? 'variant_candidate' : null;
};
const textMentionsExactName = (text: string, name: string) => {
  const phrase = ` ${cleanName(name)} `;
  if (phrase.length <= 2) return false;
  let offset = text.indexOf(phrase);
  while (offset >= 0) {
    const suffix = text.slice(offset + phrase.length).trimStart();
    if (!/^\d+(?:\s*(?:очередь|этап|кезек))?(?:\s|$)/u.test(suffix)) return true;
    offset = text.indexOf(phrase, offset + phrase.length);
  }
  return false;
};
const contextMentionsExactName = (text: string, name: string) => {
  const normalizedText = normalizeText(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
  const normalizedName = normalizeText(projectSearchName(name)).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return !!normalizedName && (` ${normalizedText} `).includes(` ${normalizedName} `);
};
const housingContextOutsideName = (text: string, name: string) => {
  const normalizedText = ` ${normalizeText(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const normalizedName = cleanName(name).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return !!normalizedName && housingContextPattern.test(normalizedText.replace(` ${normalizedName} `, ' '));
};

const now = () => new Date().toISOString();
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const sourceFor = (sources: Source[], ids: string[]) => sources.find(source => ids.includes(source.adapterId) && source.enabled && source.discoveryEnabled);

/** Private acquisition only: it never writes database state or invokes a model callback. */
export async function runMicroSearchHub(input: RunMicroSearchHubInput, onUpdate: (result: HubResult) => Promise<void>): Promise<HubResult> {
  const cutoff = Date.parse(input.acquisitionCutoffAt);
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(input.signal.reason);
  if (input.signal.aborted) abortFromCaller();
  else input.signal.addEventListener('abort', abortFromCaller, { once: true });
  const cutoffTimer = Number.isFinite(cutoff) ? setTimeout(() => controller.abort(new Error('ACQUISITION_CUTOFF')), Math.max(0, cutoff - Date.now())) : undefined;
  const rootKey = `${cleanName(input.name)}:${cityAliases(input.city)[0]?.toLowerCase() ?? cleanName(input.city)}`;
  const target: SourceTarget = { projectName: input.name, projectAliases: [input.name], city: input.city };
  const result: HubResult = { version: 1, runId: input.runId, startedAt: input.startedAt, acquisitionCutoffAt: input.acquisitionCutoffAt,
    endToEndDeadlineAt: input.endToEndDeadlineAt, checkpointAt: input.startedAt, firstUsefulAt: {}, state: 'running',
    identity: { status: 'unresolved', level: null, requested: { name: input.name, city: input.city }, canonicalKey: rootKey, candidates: [], reasons: ['No source-backed identity anchor acquired yet.'] },
    buildings: [], materials: [], excludedFindings: [], attempts: [], pending: [], analysis: 'not_requested', limitations: [] };
  const excludedByUrl = new Map<string, ExcludedFinding>();
  const byId = new Map(input.sources.map(source => [source.id, source]));
  const contexts = new Map<string, ConnectorContext>();
  const contextFor = (source: Source): ConnectorContext => {
    let context = contexts.get(source.id);
    if (!context) {
      const base = createConnectorContext(source, controller.signal);
      context = { ...base, extractMaterial: undefined, searchUrlCandidates: undefined,
        saveDiscoveryContinuation: async value => (await input.storage.put(Buffer.from(JSON.stringify(value)), 'private')).key,
        loadDiscoveryContinuation: async key => JSON.parse(Buffer.from(await input.storage.get(key)).toString('utf8')) as unknown };
      contexts.set(source.id, context);
    }
    return context;
  };
  const work: Work[] = [];
  const queued = new Set<string>();
  const active = new Set<Promise<void>>();
  const familyBusy = new Set<string>();
  let activeDiscovery = 0;
  let activeFetch = 0;
  let activeNormalize = 0;
  const records = new Map<string, { source: Source; record: SourceRecord; paths: DiscoveryPath[]; family: string }>();
  const rawDocuments = new Map<string, { source: Source; fetched: FetchResult; record: SourceRecord; paths: DiscoveryPath[]; family: string; rawKey: string; rawHash: string }>();
  const seenMaterial = new Map<string, string>();
  const targetDevelopers = new Set<string>();
  const targetAddresses = new Set<string>();
  let stopStorage = false;
  let checkpointQueue = Promise.resolve();
  const checkpoint = async (useful?: keyof HubResult['firstUsefulAt']) => {
    checkpointQueue = checkpointQueue.then(async () => {
      result.checkpointAt = now();
      if (useful && !result.firstUsefulAt[useful]) result.firstUsefulAt[useful] = result.checkpointAt;
      try { await input.storage.put(Buffer.from(JSON.stringify(result), 'utf8'), 'private'); await onUpdate(structuredClone(result)); }
      catch (error) { stopStorage = true; controller.abort(error); result.state = 'storage_error'; result.limitations.push(`Private checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); }
    });
    await checkpointQueue;
  };
  const protectsAsHousingContext = (text: string, parentMaterialKey: string | null = null) => {
    if (parentMaterialKey) return true;
    const normalized = normalizeText(text).toLowerCase();
    if (!housingContextOutsideName(normalized, input.name)) return false;
    return contextMentionsExactName(normalized, input.name) ||
      cityAliases(input.city).some(alias => contextMentionsExactName(normalized, alias)) ||
      [...targetDevelopers].some(name => normalized.includes(name)) ||
      [...targetAddresses].some(address => normalized.includes(address));
  };
  const canonicalOf = (url: string) => { try { return canonicalUrl(url); } catch { return url; } };
  const add = (task: Work) => {
    if (queued.has(task.key)) return;
    queued.add(task.key);
    work.push(task);
    work.sort((left, right) => ({ identity: 0, dependent: 1, ordinary: 2, unclear: 3 }[left.priority] - { identity: 0, dependent: 1, ordinary: 2, unclear: 3 }[right.priority]));
    result.pending.push(task);
  };
  const queueDiscover = (source: Source | undefined, family: string, query?: string, provider?: Provider, cursor?: string, priority: Work['priority'] = 'ordinary') => {
    if (!source) { result.limitations.push(`${family}: no enabled, discovery-enabled configured source adapter.`); return; }
    const key = `discover:${source.id}:${provider ?? source.adapterId}:${query ?? ''}:${cursor ?? ''}`;
    add({ key, lane: 'discover', family, priority, sourceId: source.id, target, input: { ...(query ? { query } : {}), ...(provider ? { provider } : {}), ...(cursor ? { cursor } : {}) }, notBefore: input.startedAt });
  };
  const queueUrlDiscover = (source: Source | undefined, family: string, url: string, parentMaterialKey: string) => {
    if (!source) { result.limitations.push(`${family}: no enabled, discovery-enabled public-web adapter.`); return; }
    let canonical: string;
    try { canonical = canonicalUrl(url); }
    catch { result.limitations.push(`${family}: source-backed URL could not be canonicalized.`); return; }
    add({ key: `discover-url:${source.id}:${family}:${canonical}`, lane: 'discover', family, priority: 'dependent', sourceId: source.id, target,
      input: { url: canonical, parentMaterialKey }, notBefore: now() });
  };
  const krisha = sourceFor(input.sources, ['krisha-projects']);
  const homeportal = sourceFor(input.sources, ['homeportal-search']);
  const khc = sourceFor(input.sources, ['khc-guarantee-register']);
  const web = sourceFor(input.sources, ['public-web-search']);
  const news = sourceFor(input.sources, ['google-news']);
  const googleAds = sourceFor(input.sources, ['google-ads']);
  const metaAds = sourceFor(input.sources, ['meta-ads']);
  const searchSources = [web];
  queueDiscover(krisha, 'catalog', undefined, undefined, undefined, 'identity');
  queueDiscover(homeportal, 'catalog', undefined, undefined, undefined, 'identity');
  queueDiscover(khc, 'catalog', undefined, undefined, undefined, 'identity');
  for (const provider of ['duckduckgo-lite', 'google-web'] as const) {
    queueDiscover(web, 'web:permit', `site:gov.kz разрешение "${input.name}"`, provider, undefined, 'identity');
    queueDiscover(web, 'web:news:gov', `site:gov.kz "${input.name}" ${input.city}`, provider, undefined, 'identity');
  }
  for (const [host, family] of [['korter.kz','web:korter'], ['kn.kz','web:kn']] as const) {
    for (const provider of ['duckduckgo-lite', 'google-web'] as const) queueDiscover(web, `${family}:${provider}`, `site:${host} "${input.name}" ${input.city}`, provider, undefined, 'identity');
  }
  const queryIntents = [
    [input.name, 'project'], [`${input.name} застройщик`, 'developer'], [`${input.name} инстаграм`, 'social'],
    [`${input.name} сайт`, 'site'], [`${input.name} новости`, 'news'], [`${input.name} задержка сдачи`, 'delay'],
    [`${input.name} дольщики коллективное обращение`, 'complaint'], [`${input.name} остановка строительства`, 'stoppage'],
  ] as const;
  const priorityQueries = [
    [`ЖК "${input.name}" ${input.city}`, 'project'],
    [`${input.name} ${input.city} застройщик`, 'developer'],
    [`${input.name} ${input.city} инстаграм`, 'social'],
    [`${input.name} ${input.city} сайт`, 'site'],
  ] as const;
  for (const [query, intent] of priorityQueries) for (const provider of ['duckduckgo-lite','google-web'] as const)
    queueDiscover(web, `web:${intent}:${provider}`, query, provider, undefined, 'identity');
  for (const [base, intent] of queryIntents) for (const query of [base, `${base} ${input.city}`])
    for (const provider of ['duckduckgo-lite','google-web'] as const)
      queueDiscover(web, `web:${intent}:${provider}`, query, provider, undefined, 'ordinary');
  for (const source of searchSources) if (!source) result.limitations.push('Google/DDG: public-web-search source is not configured; direct index queries inaccessible.');
  const adsQueries = [`${input.name} ${input.city}`, `${input.name} застройщик ${input.city}`];
  for (const [index, query] of adsQueries.entries()) {
    const priority = index === 0 ? 'dependent' : 'ordinary';
    queueDiscover(googleAds, 'ads', query, undefined, undefined, priority);
    queueDiscover(metaAds, 'ads', query, undefined, undefined, priority);
  }
  queueDiscover(news, 'news', `${input.name} ${input.city}`, undefined, undefined, 'dependent');
  if (!web) result.limitations.push('Korter/KN extraction requires the configured public-web-search adapter.');

  const addPath = (source: Source, record: SourceRecord, family: string, query?: string, provider?: string, indexUrl?: string, parentMaterialKey: string | null = null) => {
    const path: DiscoveryPath = { sourceId: source.id, provider: provider ?? null, query: query ?? null, indexUrl: indexUrl ?? null, locator: record.url, discoveredAt: now(), parentMaterialKey };
    const key = `${source.id}:${record.externalId}`;
    const canonical = canonicalOf(record.url);
    const excluded = excludedByUrl.get(canonical);
    if (excluded) {
      if (!excluded.paths.some(existing => existing.sourceId === path.sourceId && existing.provider === path.provider &&
        existing.query === path.query && existing.locator === path.locator && existing.parentMaterialKey === path.parentMaterialKey))
        excluded.paths.push(path);
      if (excluded.state === 'excluded') excluded.state = 'reopened';
    }
    const prior = records.get(key);
    if (prior) {
      if (!prior.record.document && record.document) prior.record.document = record.document;
      prior.paths.push(path);
      const material = result.materials.find(item => item.key === `${source.adapterId}:${record.externalId}`);
      if (material) material.paths.push(path);
      return;
    }
    records.set(key, { source, record, paths: [path], family });
    const publicationId = record.url.match(/\/(?:kz\/)?a\/show\/(\d+)(?:\/|$)/u)?.[1];
    const dedupKey = publicationId ? `krisha-sale:${publicationId}` : canonical;
    if (!seenMaterial.has(dedupKey)) {
      seenMaterial.set(dedupKey, key);
      add({ key: `fetch:${key}`, lane: 'fetch', family, priority: family === 'catalog' || family === 'sale' ? 'identity' : 'dependent', sourceId: source.id, target,
        input: { record: Object.fromEntries(Object.entries(record).filter(([field]) => field !== 'document')) as Omit<SourceRecord, 'document'> }, notBefore: now() });
    }
  };

  const discover = async (task: Work, source: Source) => {
    const context = contextFor(source);
    if (task.input.provider) {
      const query = task.input.query ?? input.name;
      let provider: Provider = task.input.provider;
      let page = await searchIndex(provider, query, context);
      result.attempts.push({ taskKey: task.key, sourceId: source.id, provider, query, access: page.access,
        continuation: null, complete: page.access.status === 'available', queuedAt: task.notBefore, startedAt: now(), finishedAt: now(),
        timingMs: { waiting: 0, fetch: 0, normalize: 0, save: 0 } });
      if (!page.hits.length || page.access.status !== 'available') {
        const reserves: Provider[] = context.searxngUrl ? ['searxng', 'searxng-warp', 'ddgs'] : ['ddgs'];
        for (const reserve of reserves) {
          const fallback = await searchIndex(reserve, query, context);
          result.attempts.push({ taskKey: `${task.key}:${reserve}`, sourceId: source.id, provider: reserve, query, access: fallback.access,
            continuation: null, complete: fallback.access.status === 'available', queuedAt: task.notBefore, startedAt: now(), finishedAt: now(),
            timingMs: { waiting: 0, fetch: 0, normalize: 0, save: 0 } });
          if (fallback.hits.length) { provider = reserve; page = fallback; break; }
        }
      }
      for (const hit of page.hits) {
        const record: SourceRecord = { externalId: sha256(hit.url), url: hit.url, kind: 'project', title: hit.reference.title,
          ...(hit.document ? { document: hit.document } : {}), data: { target, webSearch: { state: 'candidate', references: [hit.reference] } } };
        const canonical = canonicalOf(hit.url);
        const previousExclusion = excludedByUrl.get(canonical);
        const contextText = `${hit.reference.title} ${hit.reference.description}`;
        const mismatch = hit.document ? null : obviousMismatch({
          target, title: { text: hit.reference.title, lead: hit.reference.description, sourceUrl: hit.reference.indexUrl ?? hit.url, locator: hit.reference.locator },
          origin: 'search_index', protectedRelation: protectsAsHousingContext(contextText),
        });
        const alreadyTracked = [...records.values()].some(existing => canonicalOf(existing.record.url) === canonical);
        if (mismatch && !alreadyTracked && previousExclusion?.state !== 'reopened') {
          const path: DiscoveryPath = { sourceId: source.id, provider, query, indexUrl: page.indexUrl || null,
            locator: hit.reference.locator, discoveredAt: hit.reference.discoveredAt, parentMaterialKey: null };
          if (previousExclusion) {
            if (!previousExclusion.paths.some(existing => existing.provider === path.provider && existing.query === path.query && existing.locator === path.locator))
              previousExclusion.paths.push(path);
          } else {
            const finding: ExcludedFinding = { key: canonical, url: hit.url, reason: mismatch.reason, observation: mismatch.observation,
              reference: { provider: hit.reference.provider, indexUrl: hit.reference.indexUrl, locator: hit.reference.locator,
                query: hit.reference.query, title: hit.reference.title, description: hit.reference.description, discoveredAt: hit.reference.discoveredAt },
              paths: [path], state: 'excluded' };
            excludedByUrl.set(canonical, finding);
            result.excludedFindings.push(finding);
          }
          if (!previousExclusion) await checkpoint();
          continue;
        }
        addPath(source, record, task.family, query, provider, page.indexUrl, null);
      }
      if (page.access.status !== 'available') result.limitations.push(`${provider} query “${query}”: ${page.access.status}; ${page.access.message}`);
      return;
    }
    const adapter = getAdapter(source.adapterId);
    const coverage = source.coverage.find(entry => entry.regionId === input.region.id);
    const discovery: DiscoveryResult = await adapter.discover({ target, region: { id: input.region.id, name: input.region.name, externalIds: coverage?.externalIds ?? input.region.externalIds }, limit: 4,
      ...(task.input.url ? { url: task.input.url } : {}), ...(task.input.cursor ? { cursor: task.input.cursor } : {}), ...(task.input.query ? { query: task.input.query } : {}) }, context);
    const attempt: Attempt = { taskKey: task.key, sourceId: source.id, provider: null, query: task.input.query ?? null, access: discovery.access,
      continuation: discovery.nextCursor ?? null, complete: discovery.access.status === 'available' && !discovery.nextCursor, queuedAt: task.notBefore, startedAt: now(), finishedAt: now(), timingMs: { waiting: 0, fetch: 0, normalize: 0, save: 0 } };
    result.attempts.push(attempt);
    for (const record of discovery.records) {
      const family = record.kind === 'advertisement' ? 'sale' : task.family;
      addPath(source, record, family, task.input.query, source.adapterId, undefined, task.input.parentMaterialKey ?? null);
    }
    if (discovery.nextCursor && discovery.nextCursor !== task.input.cursor) {
      if (task.input.url) add({ key: `discover-url:${source.id}:${task.family}:${task.input.url}:${sha256(discovery.nextCursor)}`, lane: 'discover', family: task.family,
        priority: 'ordinary', sourceId: source.id, target, input: { ...task.input, cursor: discovery.nextCursor }, notBefore: now() });
      else queueDiscover(source, task.family, task.input.query, undefined, discovery.nextCursor,
        source.adapterId === 'krisha-projects' && discovery.nextCursor.startsWith('krisha-sales:') ? 'identity' : 'ordinary');
    }
    if (discovery.access.status !== 'available') result.limitations.push(`${source.name}: ${discovery.access.status}; ${discovery.access.message}`);
  };

  const saveFetched = async (task: Work, source: Source) => {
    const original = [...records.entries()].find(([, value]) => value.source.id === source.id && value.record.externalId === task.input.record?.externalId)?.[1];
    if (!original || !task.input.record) return;
    const adapter = getAdapter(source.adapterId);
    const fetched: FetchResult = original.record.document && source.adapterId !== 'google-news'
      ? { access: { status: 'available', message: 'Publisher document was included in the search result.', checkedAt: original.record.document.fetchedAt },
        record: original.record, document: original.record.document }
      : await adapter.fetch(task.input.record, contextFor(source));
    const document: FetchedDocument | undefined = fetched.document ?? fetched.record.document;
    const attempt: Attempt = { taskKey: task.key, sourceId: source.id, provider: null, query: null, access: fetched.access, continuation: null,
      complete: fetched.access.status === 'available' && Boolean(document), queuedAt: task.notBefore, startedAt: now(), finishedAt: now(), timingMs: { waiting: 0, fetch: 0, normalize: 0, save: 0 } };
    result.attempts.push(attempt);
    if (!document || fetched.access.status !== 'available') { result.limitations.push(`${source.name} fetch ${task.input.record.url}: ${fetched.access.status}; ${fetched.access.message}`); return; }
    const rawHash = sha256(document.body);
    let rawKey: string;
    let documentKey: string;
    try {
      rawKey = (await input.storage.put(document.body, 'private')).key;
      const envelope = { url: document.url, requestedUrl: document.requestedUrl, contentType: document.contentType, fetchedAt: document.fetchedAt, status: document.status, headers: document.headers };
      documentKey = (await input.storage.put(Buffer.from(JSON.stringify(envelope)), 'private')).key;
    } catch (error) { stopStorage = true; controller.abort(error); throw error; }
    const materialKey = `${source.adapterId}:${task.input.record.externalId}`;
    rawDocuments.set(materialKey, { source, fetched, record: task.input.record, paths: original.paths, family: original.family, rawKey, rawHash });
    const scope: Scope = { kind: 'unresolved', candidateKeys: [] };
    result.materials.push({ key: materialKey, sourceId: source.id, externalId: task.input.record.externalId, requestedUrl: document.requestedUrl,
      canonicalUrl: (() => { try { return canonicalUrl(document.url); } catch { return document.url; } })(), rawHash, contentHash: null, rawKey, documentKey, normalizedKey: null,
      captureKey: null, originalKind: 'http_document', state: 'saved_raw', scope, admission: { matches: [], relation: 'candidate', reasons: ['Original publisher bytes acquired; identity awaits native normalization.'] }, paths: [...original.paths], observations: [], duplicateOf: null, limitations: [] });
    const family = original.family;
    add({ key: `normalize:${materialKey}`, lane: 'normalize', family: original.family, priority: original.family === 'catalog' || original.family === 'sale' ? 'identity' : 'dependent',
      sourceId: source.id, target, input: { record: task.input.record }, notBefore: now() });
    const useful = family === 'catalog' || family.startsWith('web:korter') || family.startsWith('web:kn') ? 'catalog' :
      family === 'sale' ? 'sale' : family === 'ads' ? 'ads' : family === 'news' || family.startsWith('web:news') || family.startsWith('web:permit') ? 'news' :
      family.startsWith('web:social') || /instagram/u.test(document.url) ? 'social' :
      family === 'developer' || family.startsWith('web:developer') ? 'developer' :
      family === 'site' || family.startsWith('web:site') ? 'site' : undefined;
    if (useful) await checkpoint(useful);
  };

  const normalize = async (task: Work, source: Source) => {
    const record = task.input.record;
    if (!record) return;
    const key = `${source.adapterId}:${record.externalId}`;
    const saved = rawDocuments.get(key);
    if (!saved) return;
    const adapter = getAdapter(source.adapterId);
    const normalized: NormalizedSourceRecord = await adapter.normalize(saved.fetched, contextFor(source));
    const document = saved.fetched.document ?? saved.fetched.record.document;
    if (!document) return;
    const capture = await buildMaterialCapture({ document, normalized });
    let normalizedKey: string;
    let captureKey: string;
    try {
      normalizedKey = (await input.storage.put(Buffer.from(JSON.stringify(normalized)), 'private')).key;
      captureKey = (await input.storage.put(Buffer.from(JSON.stringify(capture)), 'private')).key;
    } catch (error) { stopStorage = true; controller.abort(error); throw error; }
    const material = result.materials.find(item => item.key === key);
    if (!material) return;
    material.normalizedKey = normalizedKey; material.captureKey = captureKey; material.contentHash = normalized.text ? sha256(normalized.text) : null;
    if (material.contentHash) material.duplicateOf = result.materials.find(item => item.key !== material.key && item.contentHash === material.contentHash)?.key ?? null;
    material.state = normalized.extractionStatus === 'ready' ? 'ready' : 'partial';
    const publisherTitle = string(normalized.title);
    const publisherMismatch = publisherTitle ? obviousMismatch({
      target, title: { text: publisherTitle, lead: normalized.text.slice(0, 500), sourceUrl: document.url, locator: 'normalized:title+lead' },
      origin: 'publisher', protectedRelation: protectsAsHousingContext(`${publisherTitle} ${normalized.text}`) ||
        ['krisha-projects', 'homeportal-search', 'khc-guarantee-register'].includes(source.adapterId) ||
        saved.record.kind === 'advertisement' || !!object(normalized.metadata.nativeCatalogue) ||
        normalized.metadata.nativeIdentityVerified === true || saved.paths.some(path => path.parentMaterialKey !== null),
    }) : null;
    if (publisherMismatch) {
      material.scope = { kind: 'unresolved', candidateKeys: [] };
      material.admission = { matches: [], relation: 'contradicted', reasons: [
        `Publisher title identifies another primary subject (${publisherMismatch.reason}): ${publisherMismatch.observation.quote}`,
      ] };
      await checkpoint();
      return;
    }
    const project = normalized.project;
    const nativeCatalogue = object(normalized.metadata.nativeCatalogue) ? normalized.metadata.nativeCatalogue : undefined;
    const nativeDiscovery = object(normalized.metadata.nativeDiscovery) ? normalized.metadata.nativeDiscovery : undefined;
    let ownName = string(project?.name) ?? string(nativeCatalogue?.name) ?? '';
    const sourceCityRecord = object(normalized.metadata.sourceCity) ? normalized.metadata.sourceCity : undefined;
    const sourceCityField = string(sourceCityRecord?.name) ? 'name' : string(sourceCityRecord?.name_ru) ? 'name_ru' :
      string(sourceCityRecord?.name_kz) ? 'name_kz' : undefined;
    const sourceCity = sourceCityField ? string(sourceCityRecord?.[sourceCityField]) : undefined;
    const krishaCity = normalized.metadata.nativeIdentityVerified === true && object(nativeDiscovery?.city) ? string(nativeDiscovery.city.name) : undefined;
    const sourceText = normalizeText(`${normalized.title ?? ''} ${document.url}`).toLowerCase().replace(/[-_]+/gu, ' ');
    const targetCityAliases = cityAliases(input.city);
    const knCity = nativeCatalogue?.provider === 'kn'
      ? targetCityAliases.find(alias => ` ${sourceText} `.includes(` ${normalizeText(alias).toLowerCase()} `))
      : undefined;
    if (knCity && ownName.toLowerCase().endsWith(` в ${knCity.toLowerCase()}`)) ownName = ownName.slice(0, -(` в ${knCity}`).length).trim();
    const ownCity = string(normalized.metadata.city) ?? string(normalized.metadata.cityName) ?? sourceCity ??
      string(nativeCatalogue?.city) ?? krishaCity ?? knCity;
    const relationToRequest = ownName ? nameRelation(ownName, input.name) : null;
    const cityMatch = !!ownCity && cityAliases(comparableCity(ownCity)).some(alias => targetCityAliases.includes(alias));
    const nativeIdentityAnchor = !!ownName && !!ownCity && (!!nativeCatalogue ||
      (source.adapterId === 'krisha-projects' && normalized.metadata.nativeIdentityVerified === true && !!krishaCity) ||
      (['homeportal-search', 'khc-guarantee-register'].includes(source.adapterId)));
    const identityWitness = !!relationToRequest && cityMatch && nativeIdentityAnchor;
    const exactProjectMatch = relationToRequest === 'exact' && identityWitness;
    const body = normalizeText(`${normalized.title ?? ''} ${normalized.text}`).toLowerCase();
    const conflictingNativeProject = nativeIdentityAnchor && !exactProjectMatch;
    const localHousingEvidence = normalized.provenance.some(item => {
      const quote = string(item.quote);
      return !!quote && !!string(item.locator) && contextMentionsExactName(quote, input.name) &&
        housingContextOutsideName(quote, input.name);
    });
    const textNamesProject = !conflictingNativeProject && localHousingEvidence;
    const address = project?.address ?? string(nativeCatalogue?.address);
    const sourceProjectId = string(nativeCatalogue?.sourceProjectId) ?? saved.record.externalId;
    const nativeProvider = string(nativeCatalogue?.provider) ?? source.adapterId;
    const candidateKey = `${nativeProvider}:${sourceProjectId}`;
    const proofFor = (provenance: unknown, fallbackLocator: string, quote?: string): Proof | undefined => {
      if (object(provenance) && string(provenance.sourceUrl) && string(provenance.locator)) {
        return { sourceUrl: string(provenance.sourceUrl)!, locator: string(provenance.locator)!, ...(string(provenance.quote) ? { quote: string(provenance.quote) } : {}),
          rawHash: saved.rawHash, captureKey };
      }
      if (quote) return { sourceUrl: document.url, locator: fallbackLocator, quote, rawHash: saved.rawHash, captureKey };
      return undefined;
    };
    const identityProof = proofFor(nativeCatalogue?.nameProvenance, 'normalized-project', ownName || normalized.title);
    const titleCity = targetCityAliases.find(alias => ` ${normalizeText(normalized.title ?? '').toLowerCase().replace(/[-_]+/gu, ' ')} `
      .includes(` ${normalizeText(alias).toLowerCase()} `));
    const cityProof = (nativeCatalogue?.cityProvenance ? proofFor(nativeCatalogue.cityProvenance, 'native-catalogue:city', ownCity) : undefined)
      ?? (sourceCity ? proofFor(undefined, `json:$.data.basicData.city.${sourceCityField}`, sourceCity) : undefined)
      ?? (knCity ? proofFor(undefined, titleCity ? 'html:h1' : 'url.pathname', titleCity ? normalized.title : document.url) : undefined)
      ?? (krishaCity ? proofFor(undefined, 'native-discovery:city.name', krishaCity) : undefined)
      ?? proofFor(undefined, 'normalized-metadata:city', ownCity);
    const identityEvidence = [identityProof, cityProof].filter((proof): proof is Proof => proof !== undefined);
    if (identityWitness && identityProof) {
      const existing = result.identity.candidates.find(candidate => candidate.key === candidateKey);
      if (existing) {
        if (!existing.native.some(native => native.sourceId === source.id && native.id === saved.record.externalId && native.url === document.url))
          existing.native.push({ sourceId: source.id, id: saved.record.externalId, url: document.url });
        for (const proof of identityEvidence) if (!existing.proof.some(item => item.sourceUrl === proof.sourceUrl && item.locator === proof.locator))
          existing.proof.push(proof);
      } else {
        result.identity.candidates.push({ key: candidateKey, fullName: ownName, aliases: ownName === input.name ? [] : [input.name],
          city: ownCity!, address: address ?? null, native: [{ sourceId: source.id, id: saved.record.externalId, url: document.url }],
          proof: identityEvidence, relationToRequest: relationToRequest! });
      }
      result.identity.status = 'resolved';
      result.identity.level = result.identity.candidates.some(candidate => candidate.relationToRequest === 'exact') ? 'exact' : 'brand';
      result.identity.canonicalKey = rootKey;
      result.identity.reasons = result.identity.level === 'exact'
        ? ['Exact source-backed project name and city acquired; the request key remains the original target.']
        : ['A numbered source-backed name is retained as a family candidate; the request key remains the original target.'];
    }
    if (exactProjectMatch) {
      for (const participant of normalized.participants) if (participant.role === 'developer' && participant.name) targetDevelopers.add(normalizeText(participant.name).toLowerCase());
      if (address) targetAddresses.add(normalizeText(address).toLowerCase());
    }
    const developerMatch = !conflictingNativeProject && [...targetDevelopers].some(developer => developer && body.includes(developer));
    const addressMatch = !conflictingNativeProject && [...targetAddresses].some(targetAddress => targetAddress && body.includes(targetAddress));
    const matches: AcquiredMaterial['admission']['matches'] = [];
    if (exactProjectMatch || textNamesProject) matches.push('project');
    if (developerMatch) matches.push('developer');
    if (addressMatch) matches.push('address');
    const phasePattern = /(?:^|[^\p{L}\p{N}])(?:\d+\s*(?:-я\s*)?(?:очередь|кезек|этап)|(?:очередь|кезек|этап)\s*(?:№\s*)?\d+)(?:$|[^\p{L}\p{N}])/iu;
    const phaseAfterTarget = (quote: string) => {
      const normalizedQuote = cleanName(quote);
      const targetName = cleanName(input.name);
      const boundaryName = ` ${normalizedQuote} `;
      const nameStart = boundaryName.indexOf(` ${targetName}`);
      if (nameStart < 0) return false;
      const suffix = boundaryName.slice(nameStart + targetName.length + 1).trimStart();
      return /^\d+(?:$|[^\p{L}\p{N}])/u.test(suffix);
    };
    const sourceBlock = ['krisha-projects', 'homeportal-search', 'khc-guarantee-register'].includes(source.adapterId) || nativeCatalogue
      ? undefined
      : normalized.provenance.find(item => {
        const quote = string(item.quote);
        if (!quote || !string(item.locator)) return false;
        const normalizedQuote = normalizeText(quote).toLowerCase();
        const namesTarget = textMentionsExactName(normalizedQuote, input.name) || phaseAfterTarget(quote);
        return namesTarget && (phasePattern.test(normalizedQuote) || /строит|стройк|строящ|возвод|under construction/iu.test(quote));
      });
    const sourceBlockQuote = sourceBlock ? string(sourceBlock.quote)! : undefined;
    const phaseLabel = sourceBlockQuote?.match(/(?:^|[^\p{L}\p{N}])(\d+\s*(?:-я\s*)?(?:очередь|кезек|этап)|(?:очередь|кезек|этап)\s*(?:№\s*)?\d+)(?:$|[^\p{L}\p{N}])/iu)?.[1];
    const unallocatedScope: Scope | undefined = sourceBlock
      ? { kind: 'unallocated_part', identityKey: rootKey, label: phaseLabel ? normalizeText(phaseLabel) : 'Строящаяся часть' } : undefined;
    const sourceBlockProof = sourceBlock ? proofFor(sourceBlock, 'normalized:project-block', sourceBlockQuote) : undefined;
    if (unallocatedScope && sourceBlockProof)
      material.observations.push({ field: 'projectPhase', value: unallocatedScope.label, scope: unallocatedScope, date: null, proof: [sourceBlockProof] });
    material.scope = unallocatedScope ?? (exactProjectMatch ? { kind: 'project', identityKey: rootKey } :
      { kind: 'unresolved', candidateKeys: identityWitness ? [candidateKey] : result.identity.candidates.map(candidate => candidate.key) });
    material.admission = { matches, relation: matches.length ? 'supported' : 'candidate',
      reasons: unallocatedScope ? ['A direct source block names the project and construction phase; no building is identified.'] :
        matches.length ? ['Source-local project identity or an exact project mention with same-block housing context supports relevance; host alone is not identity evidence.'] : ['Retained candidate; no target identity fact confirms relevance.'] };
    const addBuilding = (building: Building) => {
      const existing = result.buildings.find(item => item.key === building.key);
      if (!existing) { result.buildings.push(building); return; }
      if (building.targetRelation === 'supported') existing.targetRelation = 'supported';
      if (!existing.address && building.address) existing.address = building.address;
      for (const observation of building.observations) {
        if (!existing.observations.some(item => item.field === observation.field && item.value === observation.value &&
          item.proof.some(proof => observation.proof.some(candidate => candidate.sourceUrl === proof.sourceUrl && candidate.locator === proof.locator)))) {
          existing.observations.push(observation);
        }
      }
    };
    const observationsForPart = (part: Record<string, unknown>, buildingKey: string): Observation[] => {
      const scope: Scope = { kind: 'building', identityKey: rootKey, buildingKeys: [buildingKey] };
      const observations: Observation[] = [];
      const addFact = (field: string, value: unknown, provenance: unknown, locator: string) => {
        if (!['string', 'number', 'boolean'].includes(typeof value)) return;
        const proof = proofFor(provenance, locator, String(value));
        if (proof) observations.push({ field, value: value as string | number | boolean, scope, date: null, proof: [proof] });
      };
      addFact('name', part.name, part.nameProvenance, 'native-part:name');
      addFact('address', part.address, part.addressProvenance, 'native-part:address');
      addFact('status', part.status, part.statusProvenance, 'native-part:status');
      addFact('floors', part.floors, part.floorsProvenance, 'native-part:floors');
      if (object(part.completion)) {
        addFact('completionYear', part.completion.year, part.completionProvenance, 'native-part:completion');
        addFact('completionQuarter', part.completion.quarter, part.completionProvenance, 'native-part:completion');
      }
      if (object(part.geometry)) addFact('geometry', JSON.stringify(part.geometry), part.geometryProvenance, 'native-part:geometry');
      return observations;
    };
    const buildingKeys: string[] = [];
    if (nativeCatalogue && Array.isArray(nativeCatalogue.parts)) for (const part of nativeCatalogue.parts) {
      if (!object(part)) continue;
      const partId = string(part.sourcePartId) ?? string(part.id);
      if (!partId) continue;
      const projectId = string(nativeCatalogue.sourceProjectId) ?? canonicalUrl(document.url);
      const buildingKey = `${nativeProvider}:${projectId}:${partId}`;
      buildingKeys.push(buildingKey);
      const relation = exactProjectMatch ? 'supported' : 'candidate';
      addBuilding({ key: buildingKey, identityKey: rootKey, sourceId: source.id, sourceProjectId: projectId,
        sourcePartId: partId, label: string(part.name) ?? string(part.label) ?? partId,
        address: string(part.address) ?? null, targetRelation: relation, observations: observationsForPart(part, buildingKey), sameAs: [] });
    }
    if (source.adapterId === 'homeportal-search' && ownName && ownCity) {
      const objectKey = `homeportal-search:${saved.record.externalId}:object`;
      buildingKeys.push(objectKey);
      const objectScope: Scope = { kind: 'building', identityKey: rootKey, buildingKeys: [objectKey] };
      const objectObservations: Observation[] = [];
      const addObjectFact = (field: string, value: unknown, provenance: unknown, fallbackLocator: string) => {
        if (!['string', 'number', 'boolean'].includes(typeof value)) return;
        const proof = proofFor(provenance, fallbackLocator, String(value));
        if (proof) objectObservations.push({ field, value: value as string | number | boolean, scope: objectScope, date: null, proof: [proof] });
      };
      addObjectFact('address', project?.address, undefined, 'normalized-project:address');
      const legalBasis = normalized.metadata.legalBasis;
      if (object(legalBasis)) {
        addObjectFact('legalBasis.rawNumber', legalBasis.rawNumber, undefined, 'json:$.data.basicData.warranty_number');
        addObjectFact('legalBasis.rawAuthorityLabel', legalBasis.rawAuthorityLabel, undefined, 'json:$.data.basicData.authority.name');
      }
      const completionCard = normalized.metadata.completionCard;
      if (object(completionCard)) {
        for (const kind of ['planned', 'actualCompletion']) {
          const dateFact = completionCard[kind];
          if (object(dateFact)) addObjectFact(`completion.${kind}`, dateFact.value, dateFact.provenance, `json:$.data.basicData.${kind}`);
        }
      }
      for (const date of normalized.dates) if (date.provenance?.sourceUrl === document.url)
        objectObservations.push({ field: date.kind, value: date.value, scope: objectScope, date, proof: [{ ...date.provenance, rawHash: saved.rawHash, captureKey }] });
      addBuilding({ key: objectKey, identityKey: rootKey, sourceId: source.id, sourceProjectId: saved.record.externalId,
        sourcePartId: 'object', label: 'Source object', address: project?.address ?? null,
        targetRelation: exactProjectMatch ? 'supported' : 'candidate', observations: objectObservations, sameAs: [] });
    }
    if (buildingKeys.length) material.scope = { kind: 'building', identityKey: rootKey, buildingKeys };
    const linked: { url: string; family: string }[] = [];
    const addLinked = (field: string, family: string, projectOnly = false) => {
      const values = normalized.metadata[field];
      if (!Array.isArray(values)) return;
      for (const value of values) {
        if (!object(value) || (projectOnly && value.kind !== 'project')) continue;
        const provenance = object(value.provenance) ? value.provenance : undefined;
        const url = string(value.url);
        if (url && provenance?.sourceUrl === document.url && string(provenance.locator)) linked.push({ url, family });
      }
    };
    addLinked('socialProfiles', 'web:social:linked');
    addLinked('projectLinks', 'web:site:linked', true);
    addLinked('developerLinks', 'web:developer:linked');
    const linkedSeen = new Set<string>();
    for (const link of linked) {
      if (linkedSeen.has(link.url) || linkedSeen.size >= 4) continue;
      linkedSeen.add(link.url);
      queueUrlDiscover(web, link.family, link.url, key);
    }
    if (linkedSeen.size) await checkpoint();
    if (exactProjectMatch) await checkpoint('identity');
    else await checkpoint();
    if (exactProjectMatch) {
      const city = ownCity ?? input.city;
      for (const participant of normalized.participants) {
        if (participant.role !== 'developer') continue;
        const developer = participant.name;
        for (const provider of ['duckduckgo-lite','google-web'] as const) {
          queueDiscover(web, 'developer', `${developer} ${city} застройщик`, provider, undefined, 'identity');
          queueDiscover(web, 'developer', `${developer} ${city}`, provider, undefined, 'identity');
          queueDiscover(web, 'web:social:developer', `${developer} инстаграм ${city}`, provider, undefined, 'identity');
          queueDiscover(web, 'web:site:developer', `${developer} сайт ${city}`, provider, undefined, 'identity');
          queueDiscover(web, 'web:news:developer', `${developer} новости ${city}`, provider, undefined, 'identity');
          queueDiscover(web, 'web:permit:developer', `site:gov.kz ${developer} ${input.name} разрешение`, provider, undefined, 'identity');
        }
        queueDiscover(news, 'developer', `${developer} ${city}`, undefined, undefined, 'identity');
        for (const adsSource of [googleAds, metaAds]) queueDiscover(adsSource, 'ads', `${developer} ${city}`, undefined, undefined, 'dependent');
      }
      await checkpoint('developer');
    }
  };

  while (!stopStorage) {
    const time = Date.now();
    const expired = Number.isFinite(cutoff) && time >= cutoff;
    if (input.signal.aborted || expired) break;
    let launched = false;
    for (let i = 0; i < work.length && active.size < 6; i++) {
      const task = work[i]!;
      const busyKey = `${task.sourceId}:${task.family}`;
      if (familyBusy.has(busyKey)) continue;
      if (task.lane === 'discover' && activeDiscovery >= 4) continue;
      if (task.lane === 'fetch' && activeFetch >= 4) continue;
      if (task.lane === 'normalize' && activeNormalize >= 2) continue;
      work.splice(i--, 1);
      const pendingIndex = result.pending.findIndex(item => item.key === task.key);
      if (pendingIndex >= 0) result.pending.splice(pendingIndex, 1);
      const source = byId.get(task.sourceId);
      if (!source) continue;
      familyBusy.add(busyKey);
      if (task.lane === 'discover') activeDiscovery++;
      else if (task.lane === 'fetch') activeFetch++;
      else activeNormalize++;
      const operation = Promise.resolve().then(async () => {
        try {
          if (task.lane === 'discover') await discover(task, source);
          else if (task.lane === 'fetch') await saveFetched(task, source);
          else await normalize(task, source);
        } catch (error) {
          const finishedAt = now();
          const message = error instanceof Error ? error.message : String(error);
          result.attempts.push({ taskKey: task.key, sourceId: source.id, provider: task.input.provider ?? null,
            query: task.input.query ?? null, access: { status: controller.signal.aborted ? 'unavailable' : 'error', message, checkedAt: finishedAt },
            continuation: task.input.cursor ?? null, complete: false, queuedAt: task.notBefore, startedAt: finishedAt, finishedAt,
            timingMs: { waiting: 0, fetch: 0, normalize: 0, save: 0 } });
          result.limitations.push(`${task.family} (${source.name}): ${message}`);
        }
        finally {
          familyBusy.delete(busyKey);
          if (task.lane === 'discover') activeDiscovery--;
          else if (task.lane === 'fetch') activeFetch--;
          else activeNormalize--;
          active.delete(operation);
        }
      });
      active.add(operation); launched = true;
    }
    if (!active.size) break;
    if (!launched) await Promise.race(active);
    else await Promise.race(active);
  }
  if (active.size) await Promise.allSettled([...active]);
  clearTimeout(cutoffTimer);
  input.signal.removeEventListener('abort', abortFromCaller);
  if (input.signal.aborted) result.state = 'cancelled';
  else if (stopStorage) result.state = 'storage_error';
  else if (controller.signal.aborted || (Number.isFinite(cutoff) && Date.now() >= cutoff)) result.state = 'partial';
  else if (result.pending.length) result.state = 'partial';
  else result.state = result.limitations.length ? 'partial' : 'complete';
  if (result.identity.status === 'unresolved' && !result.identity.reasons.length) result.identity.reasons.push('No matching source-backed candidate was acquired; identity remains unresolved.');
  result.checkpointAt = now();
  if (!stopStorage) { try { await input.storage.put(Buffer.from(JSON.stringify(result), 'utf8'), 'private'); await onUpdate(structuredClone(result)); } catch (error) { result.state = 'storage_error'; result.limitations.push(`Private checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); } }
  return result;
}
