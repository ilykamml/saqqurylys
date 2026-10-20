import { getActiveDataset } from '../../../packages/config/src/index.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DiscoveryInput, FetchedDocument, SourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import type { Company, DurableJob, Material, Project, Region, Source, Subject } from '../../../packages/domain/src/index.js';

const identifier = z.string().trim().min(1).max(200);
const text = z.string().trim().min(1).max(1_000);
const publicUrl = z.url().max(4_096).refine(value => {
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
}, 'Требуется HTTP(S) URL без учетных данных');
const externalIds = z.record(z.string().min(1).max(100), z.union([text, z.number()])).refine(value => Object.keys(value).length <= 50, 'Слишком много внешних идентификаторов');
export const sourceTargetSchema = z.object({
  projectId: identifier.optional(), companyId: identifier.optional(), projectName: text.optional(),
  projectAliases: z.array(text).max(20).optional(), city: text.optional(), address: text.optional(),
  developerNames: z.array(text).max(20).optional(), bins: z.array(z.string().regex(/^\d{12}$/)).max(20).optional(),
  projectScope: z.enum(['whole_complex', 'explicit_part']).optional(),
  companies: z.array(z.object({ id: identifier, names: z.array(text).max(20), bins: z.array(z.string().regex(/^\d{12}$/)).max(20) }).strict()).max(20).optional(),
  point: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]).optional(),
  cadastralNumbers: z.array(text).max(10).optional(),
  sourceUrls: z.array(publicUrl).max(20).optional(),
}).strict().refine(value => !!(value.projectId || value.companyId), 'Для цели нужен ID реального проекта или компании');

export const collectionRequestSchema = z.object({
  sourceId: identifier, regionId: identifier.optional(), projectId: identifier.optional(), companyId: identifier.optional(),
  target: sourceTargetSchema.optional(), externalIds: externalIds.optional(),
  limit: z.number().int().min(1).max(1_000).optional(), externalId: identifier.optional(), url: publicUrl.optional(),
  query: z.string().trim().min(1).max(4_000).optional(), domain: text.optional(), advertiserId: identifier.optional(),
  immediateAnalysis: z.boolean().optional(), cursor: z.string().min(1).max(4_096).optional(),
}).strict().superRefine((value, context) => {
  if (value.projectId && value.companyId) context.addIssue({ code: 'custom', message: 'Укажите один предмет сбора: проект или компанию' });
  if (value.projectId && value.target?.projectId && value.projectId !== value.target.projectId || value.companyId && value.target?.companyId && value.companyId !== value.target.companyId) context.addIssue({ code: 'custom', message: 'ID цели противоречит предмету сбора' });
});
export type CollectionRequest = z.infer<typeof collectionRequestSchema>;
export const automaticCollectionSchema = z.object({
  projectId: identifier.optional(), companyId: identifier.optional(), regionId: identifier.optional(),
  sourceIds: z.array(identifier).min(1).max(50).optional(), limit: z.number().int().min(1).max(1_000).optional(),
}).strict().refine(value => !!value.projectId !== !!value.companyId, 'Укажите ровно один --project или --company');
export type AutomaticCollectionRequest = z.infer<typeof automaticCollectionSchema>;

const materialKind = z.enum(['project', 'document', 'official_notice', 'advertisement', 'news', 'telegram_post', 'court_act', 'geometry']);
export const queuedRecordSchema = z.object({ externalId: z.string().trim().min(1).max(4_096), url: publicUrl, title: z.string().optional(), kind: materialKind.optional(), data: z.record(z.string(), z.unknown()).optional() }).strict();
export interface StoredDiscoveryDocument extends Omit<FetchedDocument, 'body'> { storageKey: string }
export const storedDiscoveryDocumentSchema = z.object({
  storageKey: z.string().regex(/^private\/[a-f0-9]{2}\/[a-f0-9]{64}$/), url: publicUrl, requestedUrl: publicUrl,
  contentType: text, filename: text.optional(), fetchedAt: z.iso.datetime({ offset: true }),
  status: z.number().int().min(100).max(599), headers: z.record(z.string(), z.string()),
}).strict();

export interface TargetDescriptors { projects: Project[]; companies: Company[]; regions: Region[]; jobs?: DurableJob[] }
export interface CollectionTarget { target: SourceTarget; subject: Subject; regionId: string }

function names(values: (string | null | undefined)[]): string[] {
  return [...new Set(values.flatMap(value => value?.trim() ? [value.trim().slice(0, 1_000)] : []))].slice(0, 20);
}

export function projectTarget(project: Project, companies: Company[] = [], sourceBackedDeveloperNames: readonly string[] = [],
  projectScope?: SourceTarget['projectScope']): SourceTarget {
  const participants = project.participants.filter(participant => participant.confirmed);
  const developers = participants.filter(participant => ['developer', 'authorized_company', 'brand_owner'].includes(participant.role));
  const related = companies.filter(company => company.dataset === getActiveDataset() && !company.synthetic && (company.id === project.companyId || company.legalEntities.some(entity => participants.some(participant => participant.bin === entity.bin)))).slice(0, 20);
  const developerCompanies = related.filter(company => company.id === project.companyId || company.legalEntities.some(entity => developers.some(participant => participant.bin === entity.bin)));
  const sourceUrls = [...new Set(project.sourceUrls.flatMap(value => {
    if (!publicUrl.safeParse(value).success) return [];
    const url = new URL(value);
    const match = url.origin === 'https://api.homeportal.kz' ? /^\/api\/v1\/objects-detail\/(\d{1,10})\/?$/.exec(url.pathname) :
      /^https:\/\/(?:www\.)?homeportal\.kz$/.test(url.origin) ? /^\/(?:ru\/|kk\/|kz\/)?projects\/(\d{1,10})\/?$/.exec(url.pathname) : null;
    return match ? [`https://api.homeportal.kz/api/v1/objects-detail/${match[1]}`] : [];
  }))].sort().slice(0, 20);
  return sourceTargetSchema.parse({
    projectId: project.id, ...(related.some(company => company.id === project.companyId) ? { companyId: project.companyId } : {}),
    projectName: project.name.slice(0, 1_000),
    projectAliases: names(project.formerNames), city: project.city.slice(0, 1_000),
    ...(projectScope ? { projectScope } : {}),
    ...(project.address.trim() ? { address: project.address.slice(0, 1_000) } : {}),
    ...(project.point ? { point: project.point } : {}), ...(project.cadastralNumbers?.length ? { cadastralNumbers: project.cadastralNumbers } : {}),
    ...(sourceUrls.length ? { sourceUrls } : {}),
    developerNames: names([...sourceBackedDeveloperNames, ...developers.map(participant => participant.legalEntityName), ...developerCompanies.flatMap(company => [company.name, ...company.formerNames, ...company.legalEntities.map(entity => entity.name)])]),
    bins: names([...participants.map(participant => participant.bin), ...related.flatMap(company => company.legalEntities.map(entity => entity.bin))]).filter(bin => /^\d{12}$/.test(bin)),
    companies: related.map(company => ({ id: company.id, names: names([company.name, ...company.formerNames, ...company.legalEntities.map(entity => entity.name)]), bins: names(company.legalEntities.map(entity => entity.bin)).filter(bin => /^\d{12}$/.test(bin)) })),
  });
}

export function companyTarget(company: Company, city?: Region): SourceTarget {
  return sourceTargetSchema.parse({ companyId: company.id, ...(city ? { city: city.name } : {}),
    developerNames: names([company.name, ...company.formerNames, ...company.legalEntities.flatMap(entity => [entity.name, ...entity.formerNames])]),
    bins: names(company.legalEntities.map(entity => entity.bin)).filter(bin => /^\d{12}$/.test(bin)),
    companies: [{ id: company.id, names: names([company.name, ...company.formerNames, ...company.legalEntities.flatMap(entity => [entity.name, ...entity.formerNames])]), bins: names(company.legalEntities.map(entity => entity.bin)).filter(bin => /^\d{12}$/.test(bin)) }],
  });
}

const nativePhaseParcelSchema = z.object({
  projectId: z.string(), bridgeMaterialId: z.string(), bridgeSourceVersionId: z.string(),
  officialSourceVersionId: z.string(), notification: z.string(), partName: z.string(),
  scope: z.literal('common_participants_only'),
});
const nativeParcelFactsSchema = z.object({
  warrantyNumber: z.string(), cadastralNumber: z.string().regex(/^\d{2}[-:]\d{3}[-:]\d{3}[-:]\d{4}$/u),
  address: z.string().optional(), parts: z.array(z.object({ name: z.string() })).length(1),
  coordinates: z.array(z.object({ type: z.literal('Point'), coordinates: sourceTargetSchema.shape.point.unwrap() })).optional(),
});
const nativePhaseChecksSchema = z.record(z.string(), z.unknown());
const nativePhaseIdentitySchema = z.object({ status: z.literal('matched'), method: z.literal('programmatic'),
  subject: z.object({ type: z.literal('project'), id: z.string() }) });

/** A verified notification bridge permits phase-specific lookup, not a whole-complex parcel assertion. */
export function researchPhaseParcelTargets(project: Project, companies: Company[], materials: Material[]) {
  const target = projectTarget(project, companies, [], 'whole_complex');
  return materials.flatMap(material => {
    if (!['homeportal-search', 'homeportal-detail'].includes(material.sourceId)) return [];
    const link = nativePhaseParcelSchema.safeParse(material.metadata.researchNativePhaseLink);
    const facts = nativeParcelFactsSchema.safeParse(material.metadata.sourceReported);
    const version = material.versions.find(version => version.id === material.currentVersionId);
    if (!link.success || !facts.success || !version || link.data.projectId !== project.id
      || link.data.officialSourceVersionId !== version.sourceVersionId || link.data.notification !== facts.data.warrantyNumber
      || link.data.partName !== facts.data.parts[0]!.name || !material.url) return [];
    const bridge = materials.find(candidate => candidate.id === link.data.bridgeMaterialId);
    const bridgeVersion = bridge?.versions.find(version => version.id === bridge.currentVersionId);
    if (!bridge || bridge.sourceId !== 'krisha-projects' || bridge.metadata.nativeIdentityVerified !== true
      || bridgeVersion?.sourceVersionId !== link.data.bridgeSourceVersionId
      || bridge.metadata.identityContentHash !== bridgeVersion.significantHash
      || !bridge.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id)) return [];
    const checks = nativePhaseChecksSchema.safeParse(bridge.metadata.identityChecks);
    const identity = nativePhaseIdentitySchema.safeParse(checks.success ? checks.data[`project:${project.id}`] : undefined);
    if (!identity.success || identity.data.subject.id !== project.id) return [];
    const phase = { partName: link.data.partName, sourceVersionId: version.sourceVersionId, sourceUrl: material.url };
    return [{ phase, target: sourceTargetSchema.parse({ ...target,
      projectScope: 'explicit_part',
      address: facts.data.address?.trim() || undefined,
      point: facts.data.coordinates?.length === 1 ? facts.data.coordinates[0]!.coordinates : undefined,
      // The saved phase capture is the query provenance, not a root-project native identity anchor.
      cadastralNumbers: [facts.data.cadastralNumber], sourceUrls: [],
    }) }];
  });
}

export function collectionScope(source: Source): 'region' | 'global' | 'project' | 'company' {
  return z.enum(['region', 'global', 'project', 'company']).parse(source.config.collectionScope ?? (source.config.globalDiscovery === true ? 'global' : 'region'));
}

export function activeCities(regions: Region[]): Region[] {
  return regions.filter(region => {
    if (region.kind !== 'city' || !region.discoveryEnabled || !region.schedulesEnabled) return false;
    const parent = regions.find(candidate => candidate.id === region.parentId);
    return !parent || parent.kind === 'country' || parent.discoveryEnabled && parent.schedulesEnabled;
  }).sort((left, right) => left.id.localeCompare(right.id));
}


export function scheduledTargets(source: Source, state: TargetDescriptors, now?: Date): CollectionTarget[] {
  const cities = activeCities(state.regions).filter(city => source.coverage.some(coverage => coverage.regionId === city.id && coverage.supported));
  const projects = state.projects.filter(project => project.dataset === getActiveDataset() && !project.synthetic && !project.redirectedTo && cities.some(city => city.id === project.cityId));
  const scope = collectionScope(source);
  const candidates: CollectionTarget[] = scope === 'project' ? projects.map(project => ({
    target: projectTarget(project, state.companies, [], 'whole_complex'), subject: { type: 'project', id: project.id }, regionId: project.cityId,
  })) : scope === 'company' ? state.companies.filter(company => company.dataset === getActiveDataset() && !company.synthetic).flatMap(company => {
    const city = cities.find(candidate => projects.some(project => project.cityId === candidate.id && (project.companyId === company.id || company.projectIds.includes(project.id) || project.participants.some(participant => participant.confirmed && company.legalEntities.some(entity => entity.bin === participant.bin)))));
    return city ? [{ target: companyTarget(company, city), subject: { type: 'company' as const, id: company.id }, regionId: city.id }] : [];
  }) : [];
  const targetIds = source.config.targetIds === undefined ? undefined : z.array(identifier).max(1_000).parse(source.config.targetIds);
  const cursor = typeof source.config.targetCursor === 'string' ? source.config.targetCursor : '';
  const limit = Math.min(100, Math.max(1, typeof source.config.maxTargetsPerRun === 'number' && Number.isFinite(source.config.maxTargetsPerRun) ? Math.floor(source.config.maxTargetsPerRun) : Math.min(20, source.schedule.maxRequestsPerRun)));
  const scheduledKeys = new Set(now ? state.jobs?.map(job => job.idempotencyKey) : []);
  const ordered = candidates.filter(candidate => (!targetIds || targetIds.includes(candidate.subject.id)) &&
    (!now || !scheduledKeys.has(targetJobKey(source, candidate.subject, now)))).sort((left, right) => left.subject.id.localeCompare(right.subject.id));
  const rotated = [...ordered.filter(candidate => candidate.subject.id > cursor), ...ordered.filter(candidate => candidate.subject.id <= cursor)];
  const cursors = source.config.discoveryCursors;
  const unfinished: CollectionTarget[] = [];
  const fresh: CollectionTarget[] = [];
  for (const candidate of rotated) {
    const saved = cursors && typeof cursors === 'object' && !Array.isArray(cursors)
      ? Reflect.get(cursors, `${candidate.subject.type}:${candidate.subject.id}`) : undefined;
    (typeof saved === 'string' ? unfinished : fresh).push(candidate);
  }
  // Resume saved pages before starting another target, within the same cap and cyclic order.
  return [...unfinished, ...fresh].slice(0, limit);
}

/** Request descriptors come from the persisted subject, not caller-supplied identity assertions. */
export function requestedTarget(input: Pick<CollectionRequest, 'projectId' | 'companyId' | 'target' | 'regionId'>, state: TargetDescriptors): CollectionTarget | undefined {
  const projectId = input.projectId ?? input.target?.projectId;
  const companyId = input.companyId ?? input.target?.companyId;
  if (projectId) {
    const project = state.projects.find(candidate => candidate.id === projectId && candidate.dataset === getActiveDataset() && !candidate.synthetic && !candidate.redirectedTo);
    if (!project) throw new Error('Реальный проект сбора не найден');
    if (input.regionId && input.regionId !== project.cityId) throw new Error('Регион сбора не соответствует городу проекта');
    const target = projectTarget(project, state.companies, [], input.target?.projectScope === 'explicit_part' ? 'explicit_part' : 'whole_complex');
    if (companyId && !target.companies?.some(company => company.id === companyId)) throw new Error('Компания цели не связана с проектом');
    return { target, subject: { type: 'project', id: project.id }, regionId: project.cityId };
  }
  if (!companyId) return undefined;
  const company = state.companies.find(candidate => candidate.id === companyId && candidate.dataset === getActiveDataset() && !candidate.synthetic);
  if (!company) throw new Error('Реальная компания сбора не найдена');
  const participantProjectIds = new Set(state.projects.filter(project => project.participants.some(participant => participant.confirmed && company.legalEntities.some(entity => entity.bin === participant.bin))).map(project => project.id));
  const linkedProjects = [...state.projects, ...company.projects].filter(project => project.dataset === getActiveDataset() && !project.synthetic && (project.companyId === company.id || company.projectIds.includes(project.id) || participantProjectIds.has(project.id)));
  const cities = activeCities(state.regions);
  const city = cities.find(candidate => (!input.regionId || candidate.id === input.regionId) && linkedProjects.some(project => project.cityId === candidate.id));
  if (!city) throw new Error('У компании нет проекта в указанном активном городе');
  return { target: companyTarget(company, city), subject: { type: 'company', id: company.id }, regionId: city.id };
}

export function targetSubject(target: SourceTarget): Subject {
  if (target.projectId) return { type: 'project', id: target.projectId };
  if (target.companyId) return { type: 'company', id: target.companyId };
  throw new Error('Цель сбора не содержит предмета');
}

export function targetRecord(record: SourceRecord, target?: SourceTarget): SourceRecord {
  return target ? { ...record, data: { ...record.data, target } } : record;
}

export function collectionSlot(source: Source, now: Date): number {
  if (!Number.isFinite(source.schedule.intervalHours) || source.schedule.intervalHours <= 0) throw new Error('Интервал источника должен быть положительным');
  return Math.floor(now.getTime() / (source.schedule.intervalHours * 3_600_000));
}

export function targetJobKey(source: Source, subject: Subject, now: Date): string {
  return `scheduled-target-${source.id}-${subject.type}-${subject.id}-${collectionSlot(source, now)}`;
}

export function scheduledAt(source: Source, identity: string, now: Date): string {
  const delay = parseInt(createHash('sha256').update(`${source.id}:${identity}`).digest('hex').slice(0, 8), 16) % (source.schedule.intervalHours * 3_600_000);
  return new Date(now.getTime() + delay).toISOString();
}

const multiQueryAdapters = new Set(['gov-akimat', 'gosexpertiza', 'hearings', 'ecoportal', 'epsd', 'google-news', 'gdelt-news', 'google-ads']);

export function discoveryDefaults(source: Source, input: DiscoveryInput): DiscoveryInput {
  const config = source.config;
  const configuredIds = config.externalIds === undefined ? undefined : externalIds.parse(config.externalIds);
  const multipleCompanyBins = collectionScope(source) === 'company' && new Set([...(input.target?.bins ?? []), ...(input.target?.companies ?? []).flatMap(company => company.bins)]).size > 1;
  const projectQuery = source.adapterId === 'meta-ads' ? input.target?.projectName
    ?.replace(/^(?:ЖК|жилой комплекс|тұрғын үй кешені)\s+/iu, '').trim()
    .replace(/^(?:"(.+)"|«(.+)»|“(.+)”)$/u, (match: string, straight: string | undefined, angle: string | undefined, curly: string | undefined) => straight ?? angle ?? curly ?? match)
    .trim() : input.target?.projectName;
  return { ...input,
    externalIds: { ...input.region?.externalIds, ...configuredIds, ...input.externalIds },
    url: input.url ?? (typeof config.url === 'string' ? config.url : undefined),
    query: input.query ?? (typeof config.query === 'string' ? config.query : multiQueryAdapters.has(source.adapterId) || multipleCompanyBins ? undefined : projectQuery ?? input.target?.bins?.[0] ?? input.target?.developerNames?.[0]),
    domain: input.domain ?? (typeof config.domain === 'string' ? config.domain : undefined),
    advertiserId: input.advertiserId ?? (typeof config.advertiserId === 'string' ? config.advertiserId : undefined),
    typeName: input.typeName ?? (typeof config.typeName === 'string' ? config.typeName : undefined),
  };
}

/** Secrets exist only in the live adapter context; queues retain environment variable names, never values. */
export type SourceCredentials = { apiKey?: string; bearerToken?: string; cookie?: string; elicenseSenderPassword?: string; elicenseP12File?: string; elicenseP12Password?: string };
export function sourceCredentials(source: Source): SourceCredentials | undefined {
  const parsed = z.object({
    apiKey: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    bearerToken: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    cookie: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    elicenseSenderPassword: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    elicenseP12File: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    elicenseP12Password: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  }).strict().safeParse(source.config.credentialsEnv);
  if (!parsed.success) return undefined;
  const credentials: SourceCredentials = {};
  for (const key of ['apiKey', 'bearerToken', 'cookie', 'elicenseSenderPassword', 'elicenseP12File', 'elicenseP12Password'] as const) {
    const name = parsed.data[key];
    if (name && process.env[name]) credentials[key] = process.env[name];
  }
  return Object.keys(credentials).length ? credentials : undefined;
}
