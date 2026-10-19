import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { NormalizedSourceRecord, Provenance, SourceTarget } from '../../connectors/src/types.js';
import { legalNameKey } from '../../connectors/src/legal-identity.js';
import { canonicalUrl } from '../../connectors/src/hash.js';
import type { DurableJob, Material, MaterialVersion } from '../../domain/src/index.js';
import type { StoreState } from './state.js';
import { sourceIdentityChecksSchema } from './source-links.js';

const provenanceSchema = sourceIdentityChecksSchema.valueType.shape.evidence.element;
const identificationSchema = z.object({ name: z.string().min(1), bin: z.string().nullable(), provenance: provenanceSchema,
  rawHash: z.string().regex(/^[a-f0-9]{64}$/), fetchedAt: z.string().optional(), requestedUrl: z.string().optional() });
const claimSchema = z.object({
  id: z.string(), projectId: z.string(), sourceJobId: z.string(), materialId: z.string(), sourceVersionId: z.string(),
  rawHash: z.string(), significantHash: z.string(), name: z.string().min(1), bin: z.string().nullable(), role: z.string(),
  provenance: provenanceSchema, selfIdentification: identificationSchema.optional(),
});
export type NamedCompanyClaim = z.infer<typeof claimSchema>;
export interface NamedCaptureReference { materialId: string; sourceVersionId: string; rawHash: string; significantHash: string }
export interface NamedRegistrationReference extends NamedCaptureReference {
  name: string; bin: string; lookup: NamedCaptureReference[];
}
export interface NamedCompanyOutcome {
  key: string; name: string; status: 'resolved' | 'unresolved'; claimIds: string[]; registration?: NamedRegistrationReference;
}
export interface NamedCompanyProgress { namedCompanyClaims?: NamedCompanyClaim[]; nameOutcomes?: NamedCompanyOutcome[] }

export function namedCompanyClaims(job: DurableJob): NamedCompanyClaim[] {
  const result = job.result as NamedCompanyProgress | null;
  return (result?.namedCompanyClaims ?? []).flatMap(value => { const parsed = claimSchema.safeParse(value); return parsed.success ? [parsed.data] : []; });
}

export interface ProjectDeveloperStatement {
  name: string; bin: string | null; status: 'source_reported'; sourceName: string; sourceUrl: string;
  materialId: string; materialVersionId: string; sourceVersionId: string; rawHash: string; partIds: string[]; provenance: Provenance;
}
const participantStatementSchema = claimSchema.pick({ name: true, bin: true, role: true, provenance: true });

/** Display a captured developer claim without manufacturing a legal entity, BIN or confirmed company relationship. */
export function projectDeveloperStatements(projectId: string, materials: readonly Material[], internalReading: boolean): ProjectDeveloperStatement[] {
  const statements: ProjectDeveloperStatement[] = [];
  for (const material of materials) {
    const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
    const version = material.versions.find(version => version.id === material.currentVersionId);
    if (links.length !== 1 || links[0]!.subject.id !== projectId || !version || !material.url ||
      !version.rawHash || !/^[a-f0-9]{64}$/u.test(version.rawHash) || material.metadata.manual === true ||
      !Array.isArray(version.metadata?.namedParticipants)) continue;
    for (const raw of version.metadata.namedParticipants) {
      const parsed = participantStatementSchema.safeParse(raw);
      if (!parsed.success) continue;
      const participant = parsed.data, name = participant.name.trim(), provenance = participant.provenance;
      if (participant.role !== 'developer' || !name || provenance.sourceUrl !== material.url ||
        !provenance.quote?.includes(name) || !version.text.includes(provenance.quote) ||
        !internalReading && (material.rights !== 'public' || !version.fragments.some(fragment =>
          fragment.public && fragment.text.includes(provenance.quote!)))) continue;
      statements.push({ name, bin: participant.bin && /^\d{12}$/u.test(participant.bin) ? participant.bin : null,
        status: 'source_reported', sourceName: material.sourceName, sourceUrl: material.url,
        materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
        rawHash: version.rawHash, partIds: [...links[0]!.partIds], provenance });
    }
  }
  return statements;
}

/** Save target-local assertions while the normalized capture is still in this ingestion transaction. */
export function observeNamedCompanies(state: StoreState, normalized: NormalizedSourceRecord, target: SourceTarget | undefined,
  research: { requestId: string; sourceJobId: string }, materialId: string, sourceVersionId: string): void {
  const root = state.jobs.find(job => job.id === research.requestId);
  const child = state.jobs.find(job => job.id === research.sourceJobId && job.payload.researchRequestId === research.requestId);
  const projectId = normalized.identity?.status === 'matched' && normalized.identity.subject?.type === 'project' ? normalized.identity.subject.id : undefined;
  if (!root || root.payload.operation !== 'research-request' || !child || child.sourceId !== normalized.sourceId || child.payload.operation !== 'research-source'
    || !projectId || root.payload.projectId !== projectId || target?.projectId !== projectId) return;
  const sourceText = `${normalized.title}\n${normalized.text}`;
  const observations: Omit<NamedCompanyClaim, 'id'>[] = [];
  const add = (name: string, bin: string | null, role: string, provenance: Provenance, selfIdentification?: NamedCompanyClaim['selfIdentification']) => {
    if (!name.trim() || !legalNameKey(name) || !provenance.quote?.trim()) return;
    observations.push({ projectId, sourceJobId: child.id, materialId, sourceVersionId, rawHash: normalized.rawHash, significantHash: normalized.significantHash,
      name, bin, role, provenance, ...(selfIdentification ? { selfIdentification } : {}) });
  };
  const participants = z.array(z.object({ name: z.string().min(1), bin: z.string().nullable(), role: z.string(), provenance: provenanceSchema })).safeParse(normalized.metadata.namedParticipants);
  if (participants.success) for (const participant of participants.data) {
    if (participant.provenance.quote && sourceText.includes(participant.provenance.quote)) add(participant.name, participant.bin, participant.role, participant.provenance);
  }
  const links = z.array(z.object({ url: z.string(), relation: z.literal('developer'), provenance: provenanceSchema, selfIdentification: identificationSchema.optional() })).safeParse(normalized.metadata.developerLinks);
  if (links.success) for (const link of links.data) {
    const identification = link.selfIdentification;
    // The normalizer revalidates this anchor against the current raw DOM; extraction can omit navigation/footer links.
    // Its separately captured corporate self-name is checked again before resolving, never substituted into the parent body.
    if (identification && URL.canParse(link.provenance.sourceUrl) && canonicalUrl(link.provenance.sourceUrl) === normalized.url
      && (identification.provenance.sourceUrl === link.url || identification.requestedUrl === link.url)) {
      add(identification.name, identification.bin, 'developer', link.provenance, identification);
    }
  }
  const previous = child.result as NamedCompanyProgress | null;
  const claims = namedCompanyClaims(child);
  for (const observation of observations) {
    const id = createHash('sha256').update(JSON.stringify(observation)).digest('hex');
    if (!claims.some(claim => claim.id === id)) claims.push({ id, ...structuredClone(observation) });
  }
  child.result = { ...previous, namedCompanyClaims: claims };
}

function selectedCapture(material: Material | undefined, claim: Pick<NamedCompanyClaim, 'sourceVersionId' | 'rawHash' | 'significantHash'>): MaterialVersion | undefined {
  const version = material?.versions.find(version => version.id === material.currentVersionId);
  return version?.sourceVersionId === claim.sourceVersionId && version.rawHash === claim.rawHash && version.significantHash === claim.significantHash ? version : undefined;
}

/** Per-request observations, not the last request's mutable material metadata, own the named assertion. */
export function currentNamedCompanyClaim(state: StoreState, requestId: string, claim: NamedCompanyClaim): boolean {
  const root = state.jobs.find(job => job.id === requestId);
  const project = state.projects.find(project => project.id === claim.projectId && !project.redirectedTo);
  const child = state.jobs.find(job => job.id === claim.sourceJobId && job.payload.researchRequestId === requestId);
  if (!root || root.cancelRequested || root.status === 'cancelled' || root.payload.projectId !== claim.projectId || !project || !child || !namedCompanyClaims(child).some(saved => saved.id === claim.id)) return false;
  const material = state.materials.find(material => material.id === claim.materialId);
  const version = selectedCapture(material, claim);
  const sourceVersion = state.sourceVersions.find(version => version.id === claim.sourceVersionId && version.status === 'available');
  if (!material || material.sourceId !== child.sourceId || !version || !sourceVersion || sourceVersion.sourceId !== material.sourceId || sourceVersion.rawHash !== claim.rawHash || sourceVersion.significantHash !== claim.significantHash || material.metadata.identityContentHash !== claim.significantHash) return false;
  const checks = sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
  const check = checks.success ? checks.data[`project:${claim.projectId}`] : undefined;
  if (check?.status !== 'matched' || check.subject?.type !== 'project' || check.subject.id !== claim.projectId || !material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === claim.projectId)) return false;
  if (!claim.selfIdentification) return true;
  const identification = claim.selfIdentification;
  return state.materials.some(corporate => {
    if (!URL.canParse(identification.provenance.sourceUrl) || corporate.url !== canonicalUrl(identification.provenance.sourceUrl)) return false;
    const capture = corporate.versions.find(version => version.id === corporate.currentVersionId);
    if (!capture || capture.rawHash !== identification.rawHash) return false;
    const preserved = state.sourceVersions.find(version => version.id === capture.sourceVersionId && version.status === 'available');
    const parsed = identificationSchema.safeParse(capture.metadata?.selfIdentification);
    return !!preserved && preserved.rawHash === identification.rawHash && parsed.success && parsed.data.rawHash === identification.rawHash
      && legalNameKey(parsed.data.name) === legalNameKey(claim.name) && parsed.data.provenance.sourceUrl === identification.provenance.sourceUrl
      && parsed.data.provenance.locator === identification.provenance.locator && parsed.data.provenance.quote === identification.provenance.quote;
  });
}

export function pendingNamedCompanies(state: StoreState, requestId: string): NamedCompanyClaim[] {
  return state.jobs.filter(job => job.payload.researchRequestId === requestId && job.payload.operation === 'research-source')
    .flatMap(namedCompanyClaims).filter(claim => (!claim.bin || !!claim.selfIdentification) && currentNamedCompanyClaim(state, requestId, claim));
}

/** Only real preserved fragments can be cited. The original null-BIN assertion is never rewritten. */
export function claimEvidenceIds(material: Material, claim: NamedCompanyClaim): string[] {
  const version = selectedCapture(material, claim);
  return version?.fragments.filter(fragment => !!claim.provenance.quote && fragment.text.includes(claim.provenance.quote)).map(fragment => fragment.id) ?? [];
}
