import { getActiveDatasetSql } from '../../config/src/index.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { NormalizedSourceRecord, Provenance, SourceIdentityMatch, SourceTarget } from '../../connectors/src/types.js';
import type { CaptureEvidence, MaterialCapture, PageReviewResult } from '../../connectors/src/page-review.js';
import { reviewedMaterialKind, validateSocialPromotionProof } from '../../connectors/src/page-review.js';
import { matchSourceTarget, projectSearchName } from '../../connectors/src/entity-match.js';
import { INSTAGRAM_POST_TYPE } from '../../analysis-contracts/src/structured-facts.js';
import { nativeAdvertisementImageCapture } from '../../connectors/src/advertisement-image-publication.js';
import { IMAGE_REVIEW_MODEL, IMAGE_REVIEW_POLICY_VERSION, imageReviewVerdictSchema } from '../../../apps/analysis/src/image-review-contracts.js';
import { isProjectMediaOnly, matchProjectLocation, nativeCatalogueProjectAffiliation, type ProjectLocationWitness } from '../../connectors/src/project-location.js';
import { legalNameKey } from '../../connectors/src/legal-identity.js';
import { canonicalJson, sha256 } from '../../connectors/src/hash.js';
import type { Company, Material, Project, Subject } from '../../domain/src/index.js';
import { getPool } from './client.js';
import type { StoreState } from './state.js';
import { nativeAdCreativeFields } from './native-ad-reading.js';
import { capturedCopy } from './advertisement-text-publication.js';
const phasePattern = /(?:очеред[ьи]|этап)\s*(?:№\s*)?(\d+|[IVX]+)(?![\p{L}\p{N}])|(\d+)\s*[-–—]?\s*(?:я|ая|й|ый)?\s*(?:очеред[ьи]|этап)/iu;
const romanPhases: Record<string, string> = { I: '1', II: '2', III: '3', IV: '4', V: '5', VI: '6', VII: '7', VIII: '8', IX: '9', X: '10' };

/** Phase evidence is local to the target's own mentions, not to unrelated projects elsewhere in an article. */
export function guardResearchPhase(normalized: Pick<NormalizedSourceRecord, 'identity' | 'text' | 'title' | 'url'>, target: SourceTarget): void {
  if (normalized.identity?.status !== 'matched' || normalized.identity.subject?.type !== 'project') return;
  const requested = phasePattern.exec(target.projectName ?? '');
  const requestedNumber = requested ? (requested[1] ?? requested[2])!.toUpperCase() : undefined;
  const expected = requestedNumber ? romanPhases[requestedNumber] ?? requestedNumber : undefined;
  const nameScope: SourceTarget = { projectId: target.projectId, projectName: target.projectName, projectAliases: target.projectAliases, address: target.address };
  const contexts: string[] = [];
  for (const text of [normalized.title, normalized.text]) {
    const checked = matchSourceTarget(text, target, normalized.url);
    for (const evidence of checked.evidence) {
      if (!evidence.quote || !matchSourceTarget(evidence.quote, nameScope, normalized.url).evidence.length) continue;
      let context = evidence.quote;
      const range = /^text:offset:(\d+)-(\d+)$/.exec(evidence.locator);
      if (range) {
        // A following "Очередь 2..." sentence still describes this mention; "ЖК Другой..." does not.
        const following = text.slice(Number(range[2]), Number(range[2]) + 250);
        const attached = /^[.!?;:—–,\s-]*(?:(?:\d+\s*[-–—]?\s*(?:я|ая|й|ый)?\s*(?:очеред[ьи]|этап))|(?:(?:очеред[ьи]|этап)\s*(?:№\s*)?(?:\d+|[IVX]+)))[^.!?\n]*/iu.exec(following);
        if (attached && !/(?:ЖК|МЖК|жилой\s+комплекс)(?!\p{L})/iu.test(attached[0])) context += attached[0];
      }
      for (const section of context.split(/(?=(?<!\p{L})(?:ЖК|МЖК|жилой\s+комплекс)(?!\p{L}))/iu)) {
        if (matchSourceTarget(section, nameScope, normalized.url).evidence.length) contexts.push(section);
      }
    }
  }
  const declaredPhases = contexts.flatMap(context => {
    const declared = phasePattern.exec(context);
    if (!declared) return [];
    const number = (declared[1] ?? declared[2])!.toUpperCase();
    return [romanPhases[number] ?? number];
  });
  if (expected && (declaredPhases.some(number => number !== expected) || !declaredPhases.includes(expected)))
    normalized.identity = { ...normalized.identity, status: 'ambiguous', subject: null, reasons: [...normalized.identity.reasons, 'Источник относится к другой или отдельно названной очереди либо не подтверждает запрошенную очередь; совпадение общего названия не объединяет этапы.'] };
}

export const sourceIdentityChecksSchema = z.record(z.string(), z.object({
  status: z.enum(['matched', 'ambiguous', 'unrelated']),
  subject: z.object({ type: z.enum(['project', 'company']), id: z.string() }).nullable(),
  method: z.enum(['programmatic', 'model']),
  evidence: z.array(z.object({ sourceUrl: z.string(), locator: z.string(), quote: z.string().optional(), page: z.number().optional(), bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional() })),
  reasons: z.array(z.string()),
}));
const AUTOMATIC_BASIS = 'auto:source-identity:';

/** Decisions are per target and content version: an unrelated second query cannot erase a valid first match. */
export function applySourceIdentity(state: StoreState, material: Material, normalized: NormalizedSourceRecord, target?: SourceTarget): Subject[] {
  if (!normalized.identity && !normalized.identityChecks) return [];
  const capture = normalized.metadata.pageReview as { captureHash?: string; fingerprint?: string } | undefined;
  const sameCapture = capture?.captureHash
    ? material.metadata.identityCaptureHash === capture.captureHash && material.metadata.identityReviewFingerprint === capture.fingerprint
    : material.metadata.identityContentHash === normalized.significantHash;
  const unchangedBytes = material.versions.some(version => version.id === material.currentVersionId && version.rawHash === normalized.rawHash);
  const previous = sameCapture || unchangedBytes ? sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks) : null;
  const checks = sameCapture && previous?.success ? previous.data : {};
  const retiredChecks: Record<string, SourceIdentityMatch> = {};
  if (unchangedBytes && previous?.success) for (const [key, check] of Object.entries(previous.data))
    if (check.subject?.type === 'project' && state.projects.some(project => project.id === check.subject?.id && project.redirectedTo))
      retiredChecks[key] = check;
  const targetKey = target?.projectId ? `project:${target.projectId}` : target?.companyId ? `company:${target.companyId}` : 'source';
  if (normalized.identityChecks) {
    // A full extraction re-evaluates every observed local subject, not just the query target.
    for (const key of Object.keys(checks)) delete checks[key];
    Object.assign(checks, retiredChecks, sourceIdentityChecksSchema.parse(normalized.identityChecks));
  } else if (normalized.identity) {
    const subject = normalized.identity.subject;
    const key = subject ? `${subject.type}:${subject.id}` : targetKey;
    checks[key] = normalized.identity;
    if (key !== targetKey && targetKey !== 'source') checks[targetKey] = {
      status: 'ambiguous', subject: null, method: 'programmatic', evidence: [],
      reasons: ['Принадлежность другого субъекта не подтверждает предмет запроса.'],
    };
  }
  // Retain historical verdicts, but a replay must not reactivate a retired research alias.
  const confirmed = new Map(Object.values(checks).flatMap(check => check.status === 'matched' && check.subject
    && (check.subject.type !== 'project' || !state.projects.some(project => project.id === check.subject?.id && project.redirectedTo))
    ? [[`${check.subject.type}:${check.subject.id}`, check] as const] : []));
  const affected: Subject[] = [];
  material.links = material.links.filter(link => {
    if (!link.basis.startsWith(AUTOMATIC_BASIS) || link.subject.type !== 'material' && confirmed.has(`${link.subject.type}:${link.subject.id}`)) return true;
    affected.push(link.subject);
    const entity = link.subject.type === 'project' ? state.projects.find(item => item.id === link.subject.id) : state.companies.find(item => item.id === link.subject.id);
    if (entity && !material.links.some(other => other.id !== link.id && !other.basis.startsWith(AUTOMATIC_BASIS) && other.subject.type === link.subject.type && other.subject.id === link.subject.id)) {
      entity.materialIds = entity.materialIds.filter(id => id !== material.id);
    }
    return false;
  });
  for (const check of confirmed.values()) {
    const subject = check.subject;
    if (!subject || material.links.some(link => link.confirmed && link.subject.type === subject.type && link.subject.id === subject.id)) continue;
    const entity = subject.type === 'project' ? state.projects.find(item => item.id === subject.id) : state.companies.find(item => item.id === subject.id);
    if (!entity) throw new Error(`Подтверждённый объект связи не найден: ${subject.type}:${subject.id}`);
    const legalEntity = subject.type === 'company' ? state.companies.find(item => item.id === subject.id)?.legalEntities.find(item => normalized.participants.some(participant => participant.bin === item.bin)) : undefined;
    material.links.push({ id: randomUUID(), subject, partIds: [], legalEntityId: legalEntity?.id ?? null,
      basis: `${AUTOMATIC_BASIS}${check.method} ${check.reasons.join('; ')}`, confirmed: true, validFrom: null, validTo: null });
    if (!entity.materialIds.includes(material.id)) entity.materialIds.push(material.id);
    affected.push(subject);
  }
  material.metadata.identityChecks = checks;
  material.metadata.identityContentHash = normalized.significantHash;
  if (capture?.captureHash) {
    material.metadata.identityCaptureHash = capture.captureHash;
    material.metadata.identityReviewFingerprint = capture.fingerprint;
  } else {
    delete material.metadata.identityCaptureHash;
    delete material.metadata.identityReviewFingerprint;
  }
  return affected;
}

const identityName = (value: string): string => projectSearchName(value).normalize('NFKC').toLowerCase().replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
const excludedRole = /(?:navigation|footer|related|recommend|advertisement|search_result|menu|comment)/iu;

/** Admission to detailed reading only: a literal name never establishes a project relation. */
export function materialHasTargetSupport(capture: MaterialCapture, target: SourceTarget): boolean {
  const words = (value: string) => value.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е').match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
  const text = ` ${words(capture.text)} `;
  const names = [target.projectName, ...(target.projectAliases ?? []),
    ...(target.developerNames ?? []), ...(target.companies ?? []).flatMap(company => company.names)];
  return names.some(name => name && [projectSearchName(name), legalNameKey(name)].some(value => {
    const key = words(value);
    return key.length >= 3 && text.includes(` ${key} `);
  })) || [...(target.bins ?? []), ...(target.companies ?? []).flatMap(company => company.bins)]
    .some(bin => /^\d{12}$/u.test(bin) && text.includes(` ${bin} `));
}

const materialRelevanceSchema = z.object({
  captureHash: z.string(), targetHash: z.string(), decision: sourceIdentityChecksSchema.valueType,
  image: z.object({
    index: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/u), contextHash: z.string(),
    result: z.object({ model: z.literal(IMAGE_REVIEW_MODEL), policyVersion: z.literal(IMAGE_REVIEW_POLICY_VERSION), verdict: imageReviewVerdictSchema }),
  }).optional(),
});

/** Association-only context for one source-proved static creative, never a gallery/publication grant. */
export function nativeAdvertisementImageContext(input: {
  capture: MaterialCapture; normalized: NormalizedSourceRecord; target?: SourceTarget; project?: Project;
}) {
  const { capture, normalized, target, project } = input;
  if (!target?.projectId || !project || project.id !== target.projectId || project.redirectedTo
    || normalized.sourceId !== 'google-ads' || normalized.metadata.transport !== 'google-native-http'
    || normalized.metadata.aiUsePermitted === false || capture.origin.rawHash !== normalized.rawHash
    || !capture.parserVersion.endsWith('/google-native-material-1') || capture.origin.textOrigin !== 'ocr'
    || capture.images.length !== 1) return;
  const native = z.object({ nativeFormat: z.literal(1), lookupResponseSha256: z.string(),
    media: z.array(z.object({ url: z.string(), responseSha256: z.string().regex(/^[a-f0-9]{64}$/u) })) }).safeParse(normalized.metadata.googleNative);
  if (!native.success || native.data.lookupResponseSha256 !== capture.origin.rawHash) return;
  const image = capture.images[0]!;
  const candidate = normalized.imageCandidates?.find(candidate => image.candidates.some(resource => resource.resolvedUrl === candidate.url));
  if (!candidate || !image.locator.startsWith(candidate.provenance.locator)) return;
  const origin = nativeAdvertisementImageCapture({ sourceId: normalized.sourceId, sourceUrl: normalized.url, metadata: normalized.metadata, candidate });
  if (!origin || origin.creativeId !== normalized.externalId || origin.captureSha256 !== capture.origin.rawHash) return;
  const sha256 = capture.metadata.find(field => field.key === 'image:responseSha256' && field.locator === image.locator)?.rawValue;
  if (!sha256 || !native.data.media.some(media => media.url === candidate.url && media.responseSha256 === sha256)) return;
  const projectContext = { id: project.id, name: project.name, aliases: project.formerNames, city: project.city, address: project.address,
    developerNames: target.developerNames ?? [], sourceUrls: project.sourceUrls };
  return { image, candidate, sha256, project: projectContext,
    contextHash: sha256Value({ captureHash: capture.captureHash, target, project: projectContext, imageIndex: image.index, imageSha256: sha256 }) };
}

const sha256Value = (value: unknown): string => sha256(canonicalJson(value));

/** A stored model result is usable only for this current target, capture and still-present image. */
export function nativeAdvertisementImageReview(input: Parameters<typeof nativeAdvertisementImageContext>[0]) {
  const context = nativeAdvertisementImageContext(input);
  const saved = materialRelevanceSchema.safeParse(input.normalized.metadata.materialRelevance);
  if (!context || !saved.success || !saved.data.image || saved.data.captureHash !== input.capture.captureHash
    || saved.data.targetHash !== sha256Value(input.target) || saved.data.image.index !== context.image.index
    || saved.data.image.sha256 !== context.sha256 || saved.data.image.contextHash !== context.contextHash) return;
  return { ...context, result: saved.data.image.result };
}

/** Reuse only the current version's exact association; historical/changed targets are not a cache hit. */
export async function findNativeAdvertisementImageReview(input: Parameters<typeof nativeAdvertisementImageContext>[0]): Promise<unknown> {
  if (!nativeAdvertisementImageContext(input)) return;
  if (nativeAdvertisementImageReview(input)) return input.normalized.metadata.materialRelevance;
  const rows = (await getPool().query<{ proof: unknown }>(`SELECT m.payload#>'{metadata,materialRelevance}' AS proof
    FROM source_records record JOIN materials m ON m.id=record.material_id
    JOIN material_versions mv ON mv.id=m.current_version_id
    WHERE record.dataset=${getActiveDatasetSql()} AND record.source_id=$1 AND record.external_id=$2
      AND mv.payload->>'rawHash'=$3 AND m.payload#>>'{metadata,materialRelevance,captureHash}'=$4
      AND m.payload#>>'{metadata,materialRelevance,targetHash}'=$5 LIMIT 1`,
  [input.normalized.sourceId, input.normalized.externalId, input.capture.origin.rawHash, input.capture.captureHash, sha256Value(input.target)])).rows;
  const proof = rows[0]?.proof;
  const normalized = { ...input.normalized, metadata: { ...input.normalized.metadata, materialRelevance: proof } };
  return nativeAdvertisementImageReview({ ...input, normalized }) ? proof : undefined;
}

/** An association-only rejection is target/content-bound and cannot represent a full page reading. */
export function rejectedMaterialRelevance(input: {
  capture: MaterialCapture; normalized: NormalizedSourceRecord; target?: SourceTarget;
}): SourceIdentityMatch | undefined {
  const { capture, target } = input;
  const result = materialRelevanceSchema.safeParse(input.normalized.metadata.materialRelevance);
  if (!target || !result.success || result.data.captureHash !== capture.captureHash
    || result.data.targetHash !== sha256(canonicalJson(target))
    || capture.completeness.text !== 'complete' || capture.completeness.missingPages.length
    || materialHasTargetSupport(capture, target)) return;
  const decision = result.data.decision;
  if (decision.status !== 'unrelated' || decision.subject !== null || !decision.evidence.length
    || !decision.evidence.every(proof => proof.sourceUrl === capture.origin.sourceUrl
      && !!proof.quote?.trim() && capture.text.includes(proof.quote))) return;
  return decision;
}

/** A short association is independent of detailed reading and is valid only for these exact acquired bytes and target. */
export function confirmedMaterialRelevance(input: {
  normalized: NormalizedSourceRecord; target?: SourceTarget; captureHash: string; capture?: MaterialCapture;
}): SourceIdentityMatch | undefined {
  const saved = materialRelevanceSchema.safeParse(input.normalized.metadata.materialRelevance);
  const subject = input.target?.projectId ? { type: 'project',id: input.target.projectId }
    : input.target?.companyId ? { type: 'company',id: input.target.companyId } : undefined;
  if (!subject || !saved.success || saved.data.image || saved.data.captureHash !== input.captureHash
    || saved.data.targetHash !== sha256(canonicalJson(input.target))) return;
  const decision = saved.data.decision;
  const text = input.capture?.text ?? input.normalized.text;
  if (decision.status !== 'matched' || decision.subject?.type !== subject.type || decision.subject.id !== subject.id
    || !decision.evidence.length || !decision.evidence.every(proof => proof.sourceUrl === input.normalized.url
      && !!proof.quote?.trim() && text.includes(proof.quote))
    || input.capture?.origin.textOrigin === 'index_only' || input.normalized.metadata.articleTextAvailable === false) return;
  const scoped = { ...input.normalized,identity: decision };
  guardResearchPhase(scoped,input.target!);
  return scoped.identity?.status === 'matched' ? scoped.identity : undefined;
}


/** Convert only exact validated UTF-16 source slices; generated prose never becomes evidence. */
export function materialEvidence(capture: MaterialCapture, evidence: CaptureEvidence): Provenance | undefined {
  const block = evidence.kind === 'block' ? capture.blocks.find(block => block.index === evidence.index) : undefined;
  const field = evidence.kind === 'metadata' ? capture.metadata.find(field => field.index === evidence.index) : undefined;
  const text = block ? capture.text.slice(block.start, block.end) : field?.rawValue;
  if (text === undefined || !Number.isSafeInteger(evidence.start) || !Number.isSafeInteger(evidence.end)
    || evidence.start < 0 || evidence.end <= evidence.start || text.slice(evidence.start, evidence.end) !== evidence.quote) return;
  return { sourceUrl: capture.origin.sourceUrl, locator: `${block?.locator ?? field!.locator}:offset:${evidence.start}-${evidence.end}`,
    quote: evidence.quote, ...(block?.page != null ? { page: block.page } : {}) };
}

function krishaRadiusAddressIdentity(input: {
  capture: MaterialCapture; normalized: NormalizedSourceRecord; target?: SourceTarget; projects: Project[];
}): SourceIdentityMatch | undefined {
  const { capture, normalized, target } = input;
  if (normalized.sourceId !== "krisha-projects" || normalized.kind !== "advertisement"
    || normalized.metadata.nativeIdentityVerified === true
    || normalized.identity?.status !== "matched" || normalized.identity.method !== "programmatic"
    || normalized.identity.subject?.type !== "project" || !target?.projectId
    || normalized.identity.subject.id !== target.projectId
    || capture.origin.sourceUrl !== normalized.url || capture.origin.rawHash !== normalized.rawHash
    || !capture.parserVersion.endsWith("/krisha-sale-location-1")) return;
  const saleValue = normalized.metadata.krishaSale;
  if (!saleValue || typeof saleValue !== "object" || Array.isArray(saleValue)) return;
  const queryValue = (saleValue as Record<string, unknown>).queryUrl;
  if (typeof queryValue !== "string") return;
  let query: URL;
  try { query = new URL(queryValue); } catch { return; }
  const bounds = query.searchParams.get("bounds");
  if (query.protocol !== "https:" || !["krisha.kz", "www.krisha.kz"].includes(query.hostname)
    || !/^\/prodazha\/kvartiry\//u.test(query.pathname)
    || !bounds || !/^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/u.test(bounds)) return;
  const project = input.projects.find(candidate => candidate.id === target.projectId && !candidate.archivedAt
    && !candidate.redirectedTo && candidate.city.trim() && candidate.address.trim());
  if (!project) return;
  const sourceField = (key: string, locatorPattern: RegExp) => {
    const fields = capture.metadata.filter(field => field.key === key);
    if (fields.length !== 1 || !locatorPattern.test(fields[0]!.locator) || !fields[0]!.rawValue.trim()) return;
    return fields[0];
  };
  const city = sourceField("krisha-sale:own-city", /^json:window\.data\.adverts\[\d+\]\.city$/u);
  const fullAddress = sourceField("krisha-sale:own-full-address", /^json:window\.data\.adverts\[\d+\]\.fullAddress$/u);
  if (!city || !fullAddress) return;
  const projectTarget: SourceTarget = { projectId: project.id, city: project.city, address: project.address };
  const exactLocation = matchSourceTarget(`${city.rawValue}\n${fullAddress.rawValue}`, projectTarget, capture.origin.sourceUrl);
  if (exactLocation.status !== "matched" || exactLocation.subject?.type !== "project" || exactLocation.subject.id !== project.id) return;
  const evidence = [city, fullAddress].map(field => materialEvidence(capture, {
    kind: "metadata", index: field.index, start: 0, end: field.rawValue.length, quote: field.rawValue,
  }));
  const proofs = evidence.filter((proof): proof is Provenance => proof !== undefined);
  if (proofs.length !== evidence.length) return;
  return {
    status: "matched", subject: { type: "project", id: project.id }, method: "programmatic",
    evidence: proofs,
    reasons: ["The radius-bounded listing's own captured Krisha city and full address exactly match the active project's stored city and address; candidate proximity alone is not identity."],
  };
}

/** Read only existing exact-name/BIN/native-ID candidates; extraction never creates catalogue cards. */
export async function loadMaterialIdentityCandidates(capture: MaterialCapture, review: PageReviewResult,
  normalized: NormalizedSourceRecord, target?: SourceTarget, client: Pick<pg.PoolClient, 'query'> = getPool()): Promise<{ projects: Project[]; companies: Company[] }> {
  const projectNames = [...new Set(review.entities.filter(entity => ['project', 'project_part'].includes(entity.kind)).map(entity => identityName(entity.name)).filter(Boolean))];
  const companyNames = [...new Set(review.entities.filter(entity => ['company', 'legal_entity', 'organization'].includes(entity.kind))
    .map(entity => legalNameKey(entity.name).replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]+/gu, '')).filter(Boolean))];
  const bins = [...new Set(review.entities.flatMap(entity => entity.identifiers.filter(identifier => /^(?:bin|бин)$/iu.test(identifier.kind)
    && /^\d{12}$/u.test(identifier.value) && identifier.evidence.some(evidence => materialEvidence(capture, evidence)?.quote?.includes(identifier.value))).map(identifier => identifier.value)))];
  const native = ['krisha-projects', 'homeportal-search', 'homeportal-detail'].includes(normalized.sourceId);
  const projects = await client.query<{ payload: Project }>(`SELECT p.payload FROM projects p
    WHERE p.dataset=${getActiveDatasetSql()} AND p.redirected_to IS NULL AND p.payload->>'archivedAt' IS NULL
      AND (p.id=$1 OR p.id NOT LIKE 'project-research-%' OR p.identity_status='confirmed' AND cardinality(p.source_urls)>0)
      AND (p.id=$1 OR
      lower(regexp_replace(replace(regexp_replace(p.name,'^(МЖК|ЖК|жилой комплекс)[[:space:]]+','','i'),'ё','е'),'[^[:alnum:]]','','g'))=ANY($2::text[]) OR
      EXISTS(SELECT 1 FROM unnest(p.former_names) alias WHERE lower(regexp_replace(replace(regexp_replace(alias,'^(МЖК|ЖК|жилой комплекс)[[:space:]]+','','i'),'ё','е'),'[^[:alnum:]]','','g'))=ANY($2::text[])) OR
      EXISTS(SELECT 1 FROM source_records r WHERE r.dataset=p.dataset AND r.project_id=p.id AND r.source_id=$3 AND r.external_id=$4))`,
  [target?.projectId ?? null, projectNames, native ? normalized.sourceId : null, native ? normalized.externalId : null]);
  const legalPrefix = '^(ТОО|НАО|АО|АҚ|ЖШС|LLP|LLC|JSC|товарищество с ограниченной ответственностью|акционерное общество|жауапкершілігі шектеулі серіктестігі|жауапкершілігі шектеулі серіктестік)[[:space:]«"]+';
  const companies = await client.query<{ payload: Company }>(`SELECT c.payload FROM companies c
    WHERE c.dataset=${getActiveDatasetSql()} AND (c.id=$1 OR c.id=ANY($2::text[]) OR
      lower(regexp_replace(replace(regexp_replace(c.name,'${legalPrefix}','','i'),'ё','е'),'[^[:alnum:]]','','g'))=ANY($3::text[]) OR
      EXISTS(SELECT 1 FROM unnest(c.former_names) alias WHERE lower(regexp_replace(replace(regexp_replace(alias,'${legalPrefix}','','i'),'ё','е'),'[^[:alnum:]]','','g'))=ANY($3::text[])) OR
      EXISTS(SELECT 1 FROM brand_relations b JOIN legal_entities l ON l.id=b.legal_entity_id WHERE b.company_id=c.id AND b.confirmed AND
        (l.bin=ANY($4::text[]) OR lower(regexp_replace(replace(regexp_replace(l.official_name,'${legalPrefix}','','i'),'ё','е'),'[^[:alnum:]]','','g'))=ANY($3::text[]) OR
          EXISTS(SELECT 1 FROM unnest(l.former_names) alias WHERE lower(regexp_replace(replace(regexp_replace(alias,'${legalPrefix}','','i'),'ё','е'),'[^[:alnum:]]','','g'))=ANY($3::text[])))))`,
  [target?.companyId ?? null, target?.companies?.map(company => company.id) ?? [], companyNames, bins]);
  return { projects: projects.rows.map(row => row.payload), companies: companies.rows.map(row => row.payload) };
}

/** Each source entity is matched from its own processed mentions, never a document-wide identity verdict. */
export function resolveMaterialIdentities(input: {
  capture: MaterialCapture; review: PageReviewResult; normalized: NormalizedSourceRecord; target?: SourceTarget;
  projects: Project[]; companies: Company[];
  projectLocationWitnesses?: ProjectLocationWitness[];
}): { identity: SourceIdentityMatch; checks: Record<string, SourceIdentityMatch> } {
  const { capture, review, normalized, target } = input;
  normalized.metadata.projectLocationScope = undefined;
  normalized.metadata.projectLocationWitnesses = undefined;
  const checks: Record<string, SourceIdentityMatch> = {};
  const targetProject = target?.projectId ? input.projects.find(project => project.id === target.projectId
    && !project.archivedAt && !project.redirectedTo) : undefined;
  const socialPromotion = capture.origin.contentType === INSTAGRAM_POST_TYPE && targetProject && target?.projectId
    ? validateSocialPromotionProof(review, { capture, scope: { projectId: targetProject.id, partIds: [] },
      proof: normalized.metadata.socialPromotionProof })
    : undefined;
  const processed = new Set(review.coverage.blocks.filter(block => block.status === 'processed').map(block => block.index));
  const nativeCopy = normalized.sourceId === 'meta-ads' && normalized.metadata.transport === 'meta-ready-collector'
    && capture.origin.rawHash === normalized.rawHash && capture.origin.contentType === 'application/json'
    && capture.origin.textOrigin === 'publisher_body'
    ? capturedCopy(normalized.sourceId, normalized.metadata, normalized.rawHash, normalized.text, normalized.url) : undefined;
  const ownCreativeFields = new Set(nativeCopy?.mode === 'source_text' && nativeCopy.nativeId === normalized.externalId
    && nativeCopy.captureUrl === capture.origin.sourceUrl && nativeCopy.captureUrl === capture.origin.requestedUrl
    ? nativeAdCreativeFields(capture, nativeCopy.nativeId).map(field => field.locator) : []);
  // A selected native ad's own literal copy is not a neighboring advertisement.
  // This does not admit related/navigation groups or create publication permission.
  const excluded = new Set(review.contentGroups.filter(group => excludedRole.test(group.role)).flatMap(group =>
    group.blockIndices.filter(index => !/^advertisement$/iu.test(group.role)
      || !ownCreativeFields.has(capture.blocks.find(block => block.index === index)?.locator ?? ''))));
  const evidenceAllowed = (evidence: CaptureEvidence): boolean => !!materialEvidence(capture, evidence)
    && (evidence.kind !== 'block' || processed.has(evidence.index) && !excluded.has(evidence.index));
  const add = (subject: { type: 'project' | 'company'; id: string }, evidence: CaptureEvidence[], reason: string) => {
    const proof = evidence.filter(evidenceAllowed).flatMap(evidence => { const checked = materialEvidence(capture, evidence); return checked ? [checked] : []; });
    if (!proof.length) return;
    const key = `${subject.type}:${subject.id}`;
    const previous = checks[key]?.evidence ?? [];
    checks[key] = { status: 'matched', subject, method: 'programmatic',
      evidence: [...new Map([...previous, ...proof].map(entry => [`${entry.locator}:${entry.quote}`, entry])).values()],
      reasons: [...new Set([...(checks[key]?.reasons ?? []), reason])] };
  };
  if (review.status !== 'unavailable' && capture.origin.textOrigin !== 'index_only') for (const entity of review.entities) {
    if (!['project', 'project_part', 'company', 'legal_entity', 'organization'].includes(entity.kind)) continue;
    const evidence = [...entity.evidence, ...entity.identifiers.flatMap(identifier => identifier.evidence),
      ...review.mentions.filter(mention => mention.entityIndex === entity.index).flatMap(mention => mention.evidence),
      ...review.statements.filter(statement => statement.subjectEntityIndices.includes(entity.index) || statement.objectEntityIndices.includes(entity.index)).flatMap(statement => statement.evidence)]
      .filter(evidenceAllowed);
    const blocks = [...new Set(evidence.filter(evidence => evidence.kind === 'block').map(evidence => evidence.index))];
    // A generic organization label can still name an existing legal company;
    // only its own validated exact name/BIN proves that company, never a project.
    if (entity.kind === 'company' || entity.kind === 'legal_entity' || entity.kind === 'organization') {
      const entityBins = entity.identifiers.filter(identifier => /^(?:bin|бин)$/iu.test(identifier.kind) && /^\d{12}$/u.test(identifier.value)
        && identifier.evidence.some(proof => evidenceAllowed(proof) && proof.quote.includes(identifier.value))).map(identifier => identifier.value);
      const candidates = input.companies.filter(company => company.legalEntities.some(legal => entityBins.includes(legal.bin)));
      if (candidates.length === 1) add({ type: 'company', id: candidates[0]!.id }, evidence, 'Точный БИН в собственном локальном упоминании источника; роль в ЖК не предполагается.');
      else if (!entityBins.length) {
        const named = input.companies.filter(company => [company.name, ...company.formerNames, ...company.legalEntities.flatMap(legal => [legal.name, ...legal.formerNames])]
          .some(name => legalNameKey(name) === legalNameKey(entity.name)));
        if (named.length === 1 && evidence.some(proof => legalNameKey(proof.quote) === legalNameKey(entity.name)
          || ` ${legalNameKey(proof.quote)} `.includes(` ${legalNameKey(entity.name)} `)))
          add({ type: 'company', id: named[0]!.id }, evidence, 'Единственное точное юридическое имя/сохранённый алиас в собственном упоминании; проект и роль не выведены.');
      }
      continue;
    }
    // Evidence arrays select source occurrences; their model-supplied order cannot
    // move a locality heading below its housing rows (or above later prose).
    const literal = evidence.map(proof => ({
      quote: proof.quote,
      position: proof.kind === 'block' ? capture.blocks.find(block => block.index === proof.index)!.start + proof.start : Number.POSITIVE_INFINITY,
    })).sort((left, right) => left.position - right.position).map(proof => proof.quote).join('\n');
    for (const project of input.projects.filter(project => !project.archivedAt && !project.redirectedTo &&
      [project.name, ...project.formerNames].some(name => identityName(name) === identityName(entity.name)))) {
      const localTarget: SourceTarget = { projectId: project.id, projectName: project.name,
        projectAliases: project.formerNames.filter(name => name.trim()),
        ...(project.city.trim() ? { city: project.city } : {}), ...(project.address.trim() ? { address: project.address } : {}),
        ...(target?.projectId === project.id ? { developerNames: target.developerNames, bins: target.bins, projectScope: target.projectScope } : {}) };
      // Only explicit entity evidence can join adjacent source blocks. Navigation from another city is never included.
      let promotionFallback = false;
      let promotionConflict = false;
      const scopes = [literal, ...blocks.map(index => { const block = capture.blocks.find(block => block.index === index)!; return capture.text.slice(block.start, block.end); })];
      // Only project cards, entity-scoped galleries or a literal own location need the location bridge.
      const locationContext = ['project', 'advertisement'].includes(reviewedMaterialKind(review,normalized.kind,
        {capture,scope:{projectId:project.id,partIds:[]},proof:normalized.metadata.socialPromotionProof}))
        || review.images.some(image => image.entityIndices.includes(entity.index) && /gallery/iu.test(image.role))
        || Boolean(entity.address && evidence.some(proof => proof.quote.includes(entity.address!)));
      // As in public-web normalization, an acquired own description can precede
      // the location block. Only this entity's validated metadata may supply it,
      // and the retry may establish project media scope, never ordinary identity.
      const descriptions = locationContext && input.projectLocationWitnesses?.length
        ? evidence.filter(proof => proof.kind === 'metadata'
          && /(?:^|:)description$/iu.test(capture.metadata.find(field => field.index === proof.index)?.key ?? ''))
        : [];
      for (const text of scopes) {
        const scoped = { text, title: '', url: capture.origin.sourceUrl,
          identity: locationContext && ['public-web-search', 'project-documents'].includes(normalized.sourceId)
            ? matchProjectLocation(text, localTarget, capture.origin.sourceUrl, input.projectLocationWitnesses)
            : matchSourceTarget(text, localTarget, capture.origin.sourceUrl, 'publication') };
        if (scoped.identity.status !== 'matched' && normalized.rawHash === capture.origin.rawHash) {
          scoped.identity = nativeCatalogueProjectAffiliation({ target: localTarget, sourceUrl: capture.origin.sourceUrl,
            catalogue: normalized.metadata.nativeCatalogue }) ?? scoped.identity;
        }
        if (scoped.identity.status === 'matched' && scoped.identity.reasons.some(reason => reason.startsWith('Exact own native housing-card'))) {
          checks[`project:${project.id}`] = scoped.identity;
          break;
        }
        if (scoped.identity.status !== 'matched' && locationContext
          && ['public-web-search', 'project-documents'].includes(normalized.sourceId)) {
          for (const description of descriptions) {
            const contextual = matchProjectLocation(`${description.quote}\n\n${text}`, localTarget,
              capture.origin.sourceUrl, input.projectLocationWitnesses);
            if (contextual.status === 'matched' && isProjectMediaOnly(contextual)) {
              scoped.identity = contextual;
              break;
            }
          }
        }
        if (!isProjectMediaOnly(scoped.identity)) guardResearchPhase(scoped, localTarget);
        if (scoped.identity.status === 'unrelated' && /conflicting city, address/iu.test(scoped.identity.reasons.join(' ')))
          promotionConflict = true;
        if (scoped.identity.status === 'ambiguous' && socialPromotion?.scope.projectId === project.id
          && target?.projectId === project.id) promotionFallback = true;
        if (scoped.identity.status !== 'matched') continue;
        add({ type: 'project', id: project.id }, evidence, scoped.identity.reasons.join('; '));
        const checked = checks[`project:${project.id}`];
        if (checked && isProjectMediaOnly(scoped.identity)) {
          checked.evidence.push(...scoped.identity.evidence.filter(proof => proof.sourceUrl !== capture.origin.sourceUrl));
          normalized.metadata.projectLocationScope = 'project_media_only';
          normalized.metadata.projectLocationWitnesses = input.projectLocationWitnesses?.filter(witness => witness.projectId === project.id) ?? [];
        }
        break;
      }
      if (promotionFallback && !promotionConflict && socialPromotion?.scope.projectId === project.id
        && target?.projectId === project.id) {
        add({ type: 'project', id: project.id }, evidence,
          'Точная связь проекта с издателем подтверждена валидированной цепочкой; местоположение проекта этой публикацией не установлено.');
        break;
      }
    }
  }
  const nativeCard = ['homeportal-search', 'homeportal-detail'].includes(normalized.sourceId)
    || normalized.sourceId === 'krisha-projects' && !normalized.metadata.krishaSale;
  if (nativeCard) for (const key of Object.keys(checks)) if (key.startsWith('project:')) delete checks[key];
  // Existing verified native IDs, exact institutional BIN queries and parcel proofs remain independent of semantic availability; generic prose is not a second identity path.
  const native = normalized.sourceId === 'krisha-projects' && normalized.metadata.nativeIdentityVerified === true
    || ['homeportal-search', 'homeportal-detail'].includes(normalized.sourceId) && normalized.metadata.researchNativeIdentityConfirmed === true
    || normalized.kind === 'geometry' && normalized.geometries.some(geometry => geometry.kind === 'land_parcel' && geometry.validation === 'valid' && geometry.relation === 'confirmed');
  const nativeCompany = normalized.sourceId === 'gov4c-legal' && normalized.metadata.identityBasis === 'exact_official_bin_lookup'
    && normalized.identity?.status === 'matched' && normalized.identity.subject?.type === 'company'
    && input.companies.some(company => company.id === normalized.identity?.subject?.id &&
      company.legalEntities.some(legal => normalized.participants.some(participant => participant.bin === legal.bin)));
  if ((native || nativeCompany) && normalized.identity?.status === 'matched' && normalized.identity.method === 'programmatic' && normalized.identity.subject) {
    const krishaSale = normalized.sourceId === 'krisha-projects' && !!normalized.metadata.krishaSale;
    const capturedKrishaSaleAnchor = (proof: Provenance) => {
      if (!krishaSale || target?.projectId !== normalized.identity!.subject!.id
        || proof.sourceUrl !== capture.origin.sourceUrl || proof.locator !== 'html:.offer__advert-short-info a[href]' || !proof.quote) return false;
      try {
        const canonicalHref = new URL(proof.quote, capture.origin.sourceUrl).toString();
        return capture.links.some(link => link.rawUrl === proof.quote && link.resolvedUrl === canonicalHref);
      } catch { return false; }
    };
    const proof = normalized.identity.evidence.filter(entry => !!entry.quote && (krishaSale
      ? capturedKrishaSaleAnchor(entry)
      : capture.text.includes(entry.quote) || capture.metadata.some(field => field.rawValue.includes(entry.quote!))));
    if (proof.length && (!nativeCompany || proof.some(entry => entry.locator.endsWith(':field:name'))))
      checks[`${normalized.identity.subject.type}:${normalized.identity.subject.id}`] = { ...normalized.identity, evidence: proof };
  }
  const association = confirmedMaterialRelevance({ capture,normalized,target,captureHash: capture.captureHash });
  const catalogueAffiliation = targetProject && target?.projectId === targetProject.id && normalized.rawHash === capture.origin.rawHash
    ? nativeCatalogueProjectAffiliation({ target: { ...target, projectId: targetProject.id,
      projectName: targetProject.name, projectAliases: targetProject.formerNames, city: targetProject.city },
      sourceUrl: capture.origin.sourceUrl, catalogue: normalized.metadata.nativeCatalogue })
    : undefined;
  if (catalogueAffiliation) checks[`project:${targetProject!.id}`] = catalogueAffiliation;
  if (association?.subject && (association.subject.type === 'project'
    ? input.projects.some(project => project.id === association.subject!.id && !project.archivedAt && !project.redirectedTo)
    : input.companies.some(company => company.id === association.subject!.id)))
    checks[`${association.subject.type}:${association.subject.id}`] = association;
  const krishaAddressIdentity = krishaRadiusAddressIdentity(input);
  const krishaAddressKey = target?.projectId ? `project:${target.projectId}` : undefined;
  if (krishaAddressKey && krishaAddressIdentity && !checks[krishaAddressKey]) checks[krishaAddressKey] = krishaAddressIdentity;
  const key = target?.projectId ? `project:${target.projectId}` : target?.companyId ? `company:${target.companyId}` : undefined;
  const unresolvedEntities = targetProject ? review.entities.filter(entity => ['project', 'project_part'].includes(entity.kind)
    && [targetProject.name, ...targetProject.formerNames].some(name => identityName(name) === identityName(entity.name))) : [];
  const unresolvedMention = unresolvedEntities.length > 0;
  const unresolvedEvidence = (review.status !== 'unavailable' && capture.origin.textOrigin !== 'index_only' ? unresolvedEntities : []).flatMap(entity => [
    ...entity.evidence, ...review.mentions.filter(mention => mention.entityIndex === entity.index).flatMap(mention => mention.evidence),
  ]).filter(evidenceAllowed).flatMap(proof => {
    const checked = materialEvidence(capture, proof);
    return checked ? [checked] : [];
  });
  const fallback: SourceIdentityMatch = { status: review.status === 'reviewed' && !unresolvedMention && !nativeCard ? 'unrelated' : 'ambiguous', subject: null, method: 'programmatic',
    evidence: [...new Map(unresolvedEvidence.map(proof => [`${proof.locator}:${proof.quote}`, proof])).values()],
    // An already processed namesake is a source-identity uncertainty, not a failed reading of unrelated page inventory.
    reasons: [unresolvedEvidence.length
      ? 'Название упомянуто в разобранном тексте, но собственный город/адрес или конкретный объект не подтверждены источником; совпадение названия не устанавливает связь с ЖК.'
      : review.status === 'reviewed' ? unresolvedMention ? 'Название упомянуто, но собственное местоположение/конкретный объект не подтверждены источником.' : 'Полный разбор не установил отдельного источникового доказательства для предмета запроса.' : 'Неполный/недоступный семантический разбор сохранён; принадлежность не установлена.'] };
  if (key && !checks[key]) checks[key] = fallback;
  const imageReview = nativeAdvertisementImageReview({ capture, normalized, target, project: targetProject });
  if (key && imageReview && imageReview.result.verdict.relevance !== 'project') {
    checks[key] = { status: imageReview.result.verdict.relevance === 'unrelated' ? 'unrelated' : 'ambiguous',
      subject: null, method: 'model', reasons: [imageReview.result.verdict.reason],
      evidence: [{ sourceUrl: capture.origin.sourceUrl, locator: `${imageReview.image.locator}:sha256:${imageReview.sha256}` }] };
  }
  const identity = key ? checks[key]! : Object.values(checks).length === 1 ? Object.values(checks)[0]! : { ...fallback, status: 'ambiguous' as const };
  return { identity, checks };
}

export interface MaterialIdentityInput {
  capture: MaterialCapture; review: PageReviewResult; normalized: NormalizedSourceRecord; target?: SourceTarget;
  projectLocationWitnesses?: ProjectLocationWitness[];
}

/** Recheck current bindings as candidates, never retain their old verdicts without source evidence. */
export function revalidateMaterialIdentity(state: StoreState, material: Material | undefined,
  input: MaterialIdentityInput): void {
  const boundProjects = new Set(material?.links.filter(link => link.confirmed && link.subject.type === 'project').map(link => link.subject.id));
  const projects = state.projects.filter(project => !project.id.startsWith('project-research-')
    || project.id === input.target?.projectId || project.identityStatus === 'confirmed' && project.sourceUrls.length > 0
    || boundProjects.has(project.id));
  const resolved = resolveMaterialIdentities({ ...input, projects, companies: state.companies });
  if (material && rejectedMaterialRelevance(input)) {
    const current = material.versions.find(version => version.id === material.currentVersionId);
    const prior = sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
    // A cheap target-local decision cannot erase independent associations that
    // were already proved from these exact original bytes.
    if (current?.rawHash === input.normalized.rawHash && prior.success
      && material.metadata.identityContentHash === current.significantHash) {
      Object.assign(resolved.checks, prior.data);
      const key = input.target?.projectId ? `project:${input.target.projectId}` : `company:${input.target?.companyId}`;
      resolved.checks[key] = resolved.identity;
    }
  }
  input.normalized.identity = resolved.identity;
  input.normalized.identityChecks = resolved.checks;
}
