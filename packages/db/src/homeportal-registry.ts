import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { HomeportalRegistryCheck } from '../../analysis-contracts/src/types.js';
import { homeportalRegistryCheckSchema } from '../../analysis-contracts/src/schema.js';
import { contentHashes } from '../../connectors/src/hash.js';
import { homeportalLookup, HOMEPORTAL_LOOKUP_URL, HOMEPORTAL_REGISTRY_URL, type HomeportalLookup } from '../../connectors/src/homeportal-registry.js';
import { projectSearchName, sourceTargetFromRecord } from '../../connectors/src/entity-match.js';
import type { DiscoveryInput, FetchedDocument, NormalizedSourceRecord, SourceTarget } from '../../connectors/src/types.js';
import type { Material, MaterialVersion, Project, Source, SourceVersion } from '../../domain/src/index.js';
import { ingestSourceRecord } from './ingest.js';
import { enqueueAnalysisInState } from './queue.js';
import { mutateState } from './state.js';
import { storage } from './storage.js';

const lookupInputSchema = z.object({
  target: z.unknown(),
  region: z.object({ id: z.string().optional(), name: z.string().optional(), externalIds: z.record(z.string(), z.union([z.string(), z.number()])).optional() }).optional(),
  externalIds: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  query: z.string().optional(), cursor: z.string().optional(), url: z.string().optional(),
}).passthrough();
const captureSchema = z.object({
  version: z.literal(1), input: lookupInputSchema,
  access: z.object({ status: z.enum(['available', 'no_coverage', 'needs_configuration', 'needs_authentication', 'needs_user_action', 'permission_required', 'forbidden', 'rate_limited', 'unavailable', 'not_found', 'unsupported', 'error']), message: z.string(), checkedAt: z.string(), httpStatus: z.number().optional(), retryAfterSeconds: z.number().optional(), action: z.string().optional() }),
  outcome: homeportalRegistryCheckSchema.omit({ registry: true, provenance: true }),
  document: z.object({ url: z.string(), requestedUrl: z.string(), contentType: z.string(), fetchedAt: z.string(), status: z.number(), headers: z.record(z.string(), z.string()), filename: z.string().optional() }).nullable(),
});
const nativeCardSchema = z.object({ data: z.object({ basicData: z.object({ name: z.string(), city: z.object({ id: z.union([z.string(), z.number()]) }) }) }) });

/** Query ownership is not source-published project identity, and cannot supply model evidence. */
export function isHomeportalRegistryMaterial(material: Material, source: Source | undefined): boolean {
  return material.sourceId === 'homeportal-search' && source?.id === material.sourceId && source.adapterId === 'homeportal-search'
    && captureSchema.safeParse(material.metadata.homeportalRegistryLookup).success;
}

export async function recordHomeportalRegistryLookup(sourceId: string, lookup: HomeportalLookup | undefined,
  options: { target?: SourceTarget; regionId?: string | null; immediateAnalysis?: boolean } = {}): Promise<void> {
  if (sourceId !== 'homeportal-search' || !lookup || !options.target?.projectId) return;
  if (lookup.projectId !== options.target.projectId) throw new Error('Проверка Homeportal относится к другому поисковому запросу.');
  const { document, input, access, ...outcome } = lookup;
  const checked = homeportalLookup(input, access, document);
  if (!checked || !isDeepStrictEqual(checked, lookup)) throw new Error('Результат проверки Homeportal не соответствует исходному ответу.');
  const { body: _body, ...documentMetadata } = document ?? { body: undefined };
  const capture = captureSchema.parse({ version: 1, input, access, outcome, document: document ? documentMetadata : null });
  const eventText = JSON.stringify(capture);
  const raw = document?.body ?? Buffer.from(eventText, 'utf8');
  const normalized: NormalizedSourceRecord = {
    sourceId, externalId: `registry-lookup:${lookup.projectId}`, url: HOMEPORTAL_LOOKUP_URL,
    title: 'Проверка выдачи Жилищного портала КЖК', kind: 'official_notice', fetchedAt: lookup.checkedAt ?? access.checkedAt,
    ...contentHashes(raw, capture), parserVersion: 'homeportal-registry-lookup-1', text: eventText, pages: [],
    extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [],
    metadata: { homeportalRegistryLookup: capture, rawPublicDisplay: false, publicDisplayPermitted: false }, warnings: [],
  };
  const saved = await ingestSourceRecord({ normalized, document, regionId: options.regionId, projectId: lookup.projectId, observation: access });
  // The link scopes a collector operation, not a claimed mention in the source's empty response.
  await mutateState(state => {
    const material = state.materials.find(item => item.id === saved.materialId)!;
    for (const link of material.links.filter(link => link.subject.type === 'project' && link.subject.id === lookup.projectId)) {
      link.basis = 'Область поискового запроса сборщика; не подтверждение публикации или юридической регистрации объекта источником.';
      link.confirmed = true;
    }
    if (saved.changed || saved.extractionChanged) enqueueAnalysisInState(state, { type: 'project', id: lookup.projectId }, [], {
      immediate: options.immediateAnalysis, inputFingerprint: normalized.significantHash,
    });
  }, { scope: { projectIds: [lookup.projectId], materialIds: [saved.materialId] } });
}


/** Re-parse only selected immutable captures; never infer absence from an unstored native ID. */
export async function snapshotHomeportalRegistryChecks(input: {
  projects: Project[]; materials: Material[]; selected: { m: Material; v: MaterialVersion }[];
  sourceVersions: SourceVersion[]; sources: Source[]; selection?: HomeportalRegistryCheck[];
}): Promise<HomeportalRegistryCheck[]> {
  const checks: HomeportalRegistryCheck[] = [];
  const source = input.sources.find(source => source.id === 'homeportal-search');
  for (const project of input.projects) {
    const unknown: HomeportalRegistryCheck = { registry: 'khc_housing_portal', projectId: project.id, state: 'not_checked', checkedAt: null,
      sourceUrl: HOMEPORTAL_REGISTRY_URL, query: null, cityId: null, reason: 'В выбранном снимке нет выполненной применимой проверки Жилищного портала КЖК.', provenance: null };
    const pinned = input.selection?.find(check => check.projectId === project.id);
    if (input.selection && !pinned?.provenance) { checks.push(pinned ? structuredClone(pinned) : unknown); continue; }
    if (!source || source.adapterId !== 'homeportal-search' || source.config.publicFacts !== true) { checks.push(unknown); continue; }
    const candidates: HomeportalRegistryCheck[] = [];
    for (const material of input.materials) {
      if (!material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id)) continue;
      if (pinned?.provenance && material.id !== pinned.provenance.materialId) continue;
      const version = pinned?.provenance ? material.versions.find(version => version.id === pinned.provenance!.materialVersionId)
        : isHomeportalRegistryMaterial(material, source) ? material.versions.find(version => version.id === material.currentVersionId)
          : input.selected.find(selected => selected.m.id === material.id)?.v;
      if (!version) continue;
      const original = input.sourceVersions.find(original => original.id === version.sourceVersionId && original.rawHash === version.rawHash);
      if (!original || !original.storageKey || original.status !== 'available') continue;
      if (isHomeportalRegistryMaterial(material, source)) {
        const capture = captureSchema.parse(version.metadata?.homeportalRegistryLookup);
        const target = sourceTargetFromRecord({ externalId: original.externalId, url: original.url, data: { target: capture.input.target } });
        if (!target) throw new Error('В сохранённой проверке Homeportal отсутствует допустимая область запроса.');
        if (target.projectId !== project.id) continue;
        const lookupInput: DiscoveryInput = { ...capture.input, target };
        const raw = await storage.get(original.storageKey);
        if (createHash('sha256').update(raw).digest('hex') !== original.rawHash || contentHashes(raw, capture).significantHash !== version.significantHash) throw new Error('Сохранённый оригинал проверки Homeportal изменён.');
        const document: FetchedDocument | undefined = capture.document ? { ...capture.document, body: raw } : undefined;
        const evaluated = homeportalLookup(lookupInput, capture.access, document);
        if (!evaluated) throw new Error('Не найден контекст сохранённой проверки Homeportal.');
        const { input: _input, access: _access, document: _document, ...outcome } = evaluated;
        if (!isDeepStrictEqual(outcome, capture.outcome)) throw new Error('Состояние проверки Homeportal не соответствует сохранённому ответу.');
        candidates.push({ registry: 'khc_housing_portal', ...outcome, provenance: {
          materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId, rawHash: version.rawHash, locator: 'json:$.data.objects',
        } });
      } else if (['homeportal-search', 'homeportal-detail'].includes(material.sourceId) && /^\d{1,10}$/u.test(original.externalId)
        && version.extractionStatus === 'ready' && project.identityStatus === 'confirmed' && version.metadata?.sourceFlagged === false
        && version.metadata.publicFactsPermitted === true) {
        const raw = await storage.get(original.storageKey);
        if (createHash('sha256').update(raw).digest('hex') !== original.rawHash) throw new Error('Сохранённая карточка Homeportal изменена.');
        const card = nativeCardSchema.safeParse(JSON.parse(Buffer.from(raw).toString('utf8')));
        const cityId = source.coverage.find(coverage => coverage.regionId === project.cityId)?.externalIds.cityId;
        if (!card.success || cityId === undefined || String(card.data.data.basicData.city.id) !== String(cityId)
          || ![project.name, ...project.formerNames].some(name => projectSearchName(name).normalize('NFKC').toLowerCase() === projectSearchName(card.data.data.basicData.name).normalize('NFKC').toLowerCase())) continue;
        // A verified native object card is positive presence, not proof of a particular funding route.
        candidates.push({ ...unknown, state: 'found', checkedAt: version.fetchedAt, sourceUrl: `https://homeportal.kz/ru/projects/${original.externalId}`,
          reason: 'В выбранном снимке сохранена подтверждённая карточка объекта Жилищного портала КЖК.',
          provenance: { materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId, rawHash: version.rawHash, locator: 'json:$.data.basicData' } });
      }
    }
    candidates.sort((a, b) => (b.checkedAt ?? '').localeCompare(a.checkedAt ?? '') || Number(b.state === 'found') - Number(a.state === 'found'));
    const selected = candidates[0] ?? unknown;
    if (pinned && !isDeepStrictEqual(selected, pinned)) throw new Error('Замороженная проверка Homeportal не соответствует выбранному оригиналу.');
    checks.push(selected);
  }
  return checks.sort((a, b) => a.projectId.localeCompare(b.projectId));
}
