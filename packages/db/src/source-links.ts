import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { NormalizedSourceRecord, SourceTarget } from '../../connectors/src/types.js';
import type { Material, Subject } from '../../domain/src/index.js';
import type { StoreState } from './state.js';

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
  if (!normalized.identity) return [];
  const previous = material.metadata.identityContentHash === normalized.significantHash
    ? sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks) : null;
  const checks = previous?.success ? previous.data : {};
  const key = target?.projectId ? `project:${target.projectId}` : target?.companyId ? `company:${target.companyId}`
    : normalized.identity.subject ? `${normalized.identity.subject.type}:${normalized.identity.subject.id}` : 'source';
  checks[key] = normalized.identity;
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
  return affected;
}
