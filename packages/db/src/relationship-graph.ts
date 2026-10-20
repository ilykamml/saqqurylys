import { createHash } from 'node:crypto';
import { canonicalUrl } from '../../connectors/src/hash.js';
import type { Actor, CatalogFilters, Dataset, Participation, ProjectSummary } from '../../domain/src/index.js';
import { getPool } from './client.js';
import { getDemoVisibility } from './demo-visibility.js';
import { readCatalog } from './reads.js';
import { DataError } from './service.js';

export const RELATIONSHIP_GRAPH_LIMITS = { projects: 200, companies: 1_000, participations: 2_000, materials: 2_000, materialLinks: 10_000, evidence: 10_000 } as const;

export interface GraphSource {
  evidenceId: string;
  materialId: string;
  materialVersionId: string;
  sourceVersionId: string;
}
export interface GraphMaterialSource {
  materialId: string;
  materialVersionId: string;
  sourceVersionId: string;
  sourceId: string;
}
export type RelationshipNode =
  | { id: string; kind: 'project'; entityId: string; name: string; regionId: string; cityId: string; stage: ProjectSummary['stage']; identityStatus: ProjectSummary['identityStatus'] }
  | { id: string; kind: 'company'; entityId: string; name: string }
  | { id: string; kind: 'material'; name: string; destinationCount: number; sources: GraphMaterialSource[] };
export type RelationshipEdge =
  | { id: string; kind: 'participation'; from: string; to: string; role: Participation['role']; participationId: string; brandRelationId: string; identityRole: string; legalEntityId: string; partIds: string[]; validFrom: string | null; validTo: string | null; evidenceIds: string[]; identityEvidenceIds: string[]; sources: GraphSource[] }
  | { id: string; kind: 'project_company'; from: string; to: string; provenance: { projectId: string; field: 'companyId' } }
  | { id: string; kind: 'material_link'; from: string; to: string; links: { id: string; materialId: string; partIds: string[]; legalEntityId: string | null; validFrom: string | null; validTo: string | null }[] };
export interface RelationshipGraph {
  schemaVersion: 1;
  dataset: Dataset;
  nodes: RelationshipNode[];
  edges: RelationshipEdge[];
  sharedMaterialsIncluded: boolean;
  counts: { projects: number; companies: number; participations: number; projectAssignments: number; sharedPublications: number };
  limits: typeof RELATIONSHIP_GRAPH_LIMITS;
}
interface CompanyRow { id: string; name: string }
interface ParticipationRow {
  id: string; project_id: string; company_id: string; brand_id: string; identity_role: string;
  legal_entity_id: string; role: Participation['role']; part_ids: string[]; valid_from: string | null; valid_to: string | null;
  evidence_ids: string[]; identity_evidence_ids: string[];
}
interface PublicationRow {
  id: string; title: string; url: string | null; original_id: string | null; raw_hash: string;
  material_version_id: string; source_version_id: string; source_id: string;
}
interface LinkRow {
  id: string; material_id: string; subject_type: 'project' | 'company'; subject_id: string;
  part_ids: string[]; legal_entity_id: string | null; valid_from: string | null; valid_to: string | null;
}
const nodeId = (kind: 'project' | 'company', id: string) => `${kind}:${id}`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function bounded(count: number, limit: number): void {
  if (count > limit) throw new DataError('Граф превышает допустимый объём. Уточните поиск или фильтры каталога.', 413);
}

/** Saved catalogue facts only. No provider/model call, work creation, raw material body or storage key. */
export async function readRelationshipGraph(actor: Actor, filters: CatalogFilters = {}, options: { includeSharedMaterials?: boolean } = {}): Promise<RelationshipGraph> {
  if (!actor?.id || !['admin', 'analyst'].includes(actor.role)) throw new DataError('Требуется учётная запись сотрудника', 403);
  // Reuse the catalogue's authoritative dataset, demo, region, identity, history and archive policy.
  const first = await readCatalog({ ...filters, page: 1, pageSize: 100 }, false, true);
  bounded(first.total, RELATIONSHIP_GRAPH_LIMITS.projects);
  const projects = first.total > 100 ? [...first.items, ...(await readCatalog({ ...filters, page: 2, pageSize: 100 }, false, true)).items] : first.items;
  const dataset = first.mode;
  const showSynthetic = dataset !== 'demo' || await getDemoVisibility();
  const projectIds = projects.map(project => project.id);
  const projectScoped = Boolean(filters.regionId || filters.region || filters.cityId || filters.stage || filters.zone || filters.basis || filters.factor || filters.dataAvailability || filters.reportStatus);
  const term = filters.q?.trim() ? `%${filters.q.trim().replace(/[\\%_]/g, '\\$&')}%` : null;
  // Unattached companies remain global nodes. A company attached only to an excluded project does not leak through that branch.
  const companies = (await getPool().query<CompanyRow>(`
    SELECT c.id,c.name FROM companies c
    WHERE c.dataset=$1 AND ($2::boolean OR COALESCE(c.payload->>'synthetic','false')<>'true')
      AND (EXISTS(SELECT 1 FROM projects p WHERE p.id=ANY($3::text[]) AND p.dataset=$1
        AND (p.company_id=c.id OR EXISTS(SELECT 1 FROM participations pa
          JOIN legal_entities le ON le.id=pa.legal_entity_id AND le.dataset=$1
          JOIN brand_relations br ON br.legal_entity_id=le.id AND br.company_id=c.id AND br.confirmed
          WHERE pa.project_id=p.id AND pa.confirmed)))
        OR ($4::boolean AND ($5::text IS NULL OR c.name ILIKE $5 OR array_to_string(c.former_names,' ') ILIKE $5)
          AND NOT EXISTS(SELECT 1 FROM projects p WHERE p.dataset=$1
            AND (p.company_id=c.id OR EXISTS(SELECT 1 FROM participations pa
              JOIN legal_entities le ON le.id=pa.legal_entity_id AND le.dataset=$1
              JOIN brand_relations br ON br.legal_entity_id=le.id AND br.company_id=c.id AND br.confirmed
              WHERE pa.project_id=p.id AND pa.confirmed)))))
    ORDER BY c.id LIMIT $6`, [dataset, showSynthetic, projectIds, !projectScoped, term, RELATIONSHIP_GRAPH_LIMITS.companies + 1])).rows;
  bounded(companies.length, RELATIONSHIP_GRAPH_LIMITS.companies);
  const companyIds = companies.map(company => company.id);
  const roles = (await getPool().query<ParticipationRow>(`
    SELECT pa.id,pa.project_id,c.id AS company_id,br.id AS brand_id,br.role AS identity_role,
      pa.legal_entity_id,pa.role,pa.valid_from::text,pa.valid_to::text,pa.evidence_ids,br.evidence_ids AS identity_evidence_ids,
      COALESCE((SELECT array_agg(pp.part_id ORDER BY pp.part_id) FROM participation_parts pp WHERE pp.participation_id=pa.id),'{}'::text[]) AS part_ids
    FROM participations pa
    JOIN projects p ON p.id=pa.project_id AND p.dataset=$1
    JOIN legal_entities le ON le.id=pa.legal_entity_id AND le.dataset=$1
    JOIN brand_relations br ON br.legal_entity_id=le.id AND br.confirmed
    JOIN companies c ON c.id=br.company_id AND c.dataset=$1
    WHERE pa.confirmed AND pa.project_id=ANY($2::text[]) AND c.id=ANY($3::text[])
    ORDER BY pa.id,br.id LIMIT $4`, [dataset, projectIds, companyIds, RELATIONSHIP_GRAPH_LIMITS.participations + 1])).rows;
  bounded(roles.length, RELATIONSHIP_GRAPH_LIMITS.participations);
  const evidenceIds = [...new Set(roles.flatMap(role => [...role.evidence_ids, ...role.identity_evidence_ids]))];
  bounded(evidenceIds.length, RELATIONSHIP_GRAPH_LIMITS.evidence);
  const sources = evidenceIds.length ? (await getPool().query<GraphSource>(`
    SELECT e.id AS "evidenceId",e.material_id AS "materialId",e.material_version_id AS "materialVersionId",e.source_version_id AS "sourceVersionId"
    FROM evidence_fragments e
    JOIN materials m ON m.id=e.material_id AND m.dataset=$1
    JOIN material_versions mv ON mv.id=e.material_version_id AND mv.material_id=m.id AND mv.source_version_id=e.source_version_id
    JOIN source_versions sv ON sv.id=e.source_version_id
    JOIN source_records sr ON sr.id=sv.source_record_id AND sr.dataset=$1 AND sr.material_id=m.id
    WHERE e.id=ANY($2::text[]) AND ($3::boolean OR COALESCE(m.payload->>'synthetic','false')<>'true')
    ORDER BY e.id`, [dataset, evidenceIds, showSynthetic])).rows : [];
  const sourceById = new Map(sources.map(source => [source.evidenceId, source]));
  const nodes: RelationshipNode[] = [
    ...projects.map(project => ({ id: nodeId('project', project.id), kind: 'project' as const, entityId: project.id, name: project.name, regionId: project.regionId, cityId: project.cityId, stage: project.stage, identityStatus: project.identityStatus })),
    ...companies.map(company => ({ id: nodeId('company', company.id), kind: 'company' as const, entityId: company.id, name: company.name })),
  ];
  const edges: RelationshipEdge[] = roles.map(role => ({
    id: `participation:${role.id}:${role.brand_id}`, kind: 'participation', from: nodeId('project', role.project_id), to: nodeId('company', role.company_id),
    role: role.role, participationId: role.id, brandRelationId: role.brand_id, identityRole: role.identity_role, legalEntityId: role.legal_entity_id,
    partIds: role.part_ids, validFrom: role.valid_from, validTo: role.valid_to, evidenceIds: role.evidence_ids, identityEvidenceIds: role.identity_evidence_ids,
    sources: [...new Set([...role.evidence_ids, ...role.identity_evidence_ids])].flatMap(id => sourceById.has(id) ? [sourceById.get(id)!] : []),
  }));
  let projectAssignments = 0;
  const companySet = new Set(companyIds);
  for (const project of projects) if (project.companyId && companySet.has(project.companyId)) {
    edges.push({ id: `project_company:${project.id}:${project.companyId}`, kind: 'project_company', from: nodeId('project', project.id), to: nodeId('company', project.companyId), provenance: { projectId: project.id, field: 'companyId' } });
    projectAssignments++;
  }
  let sharedPublications = 0;
  if (options.includeSharedMaterials) sharedPublications = await appendSharedPublications(nodes, edges, dataset, showSynthetic, projectIds, companyIds);
  return { schemaVersion: 1, dataset, nodes: nodes.sort((a, b) => a.id.localeCompare(b.id)), edges: edges.sort((a, b) => a.id.localeCompare(b.id)),
    sharedMaterialsIncluded: options.includeSharedMaterials === true,
    counts: { projects: projects.length, companies: companies.length, participations: roles.length, projectAssignments, sharedPublications }, limits: RELATIONSHIP_GRAPH_LIMITS };
}

async function appendSharedPublications(nodes: RelationshipNode[], edges: RelationshipEdge[], dataset: string, showSynthetic: boolean, projectIds: string[], companyIds: string[]): Promise<number> {
  const publications = (await getPool().query<PublicationRow>(`
    SELECT m.id,m.title,m.payload->>'url' AS url,m.payload->>'originalPublicationId' AS original_id,sv.raw_hash,
      mv.id AS material_version_id,mv.source_version_id,m.source_id
    FROM materials m
    JOIN material_versions mv ON mv.id=m.current_version_id AND mv.material_id=m.id
    JOIN source_versions sv ON sv.id=mv.source_version_id
    JOIN source_records sr ON sr.id=sv.source_record_id AND sr.dataset=$1 AND sr.material_id=m.id
    WHERE m.dataset=$1 AND ($2::boolean OR COALESCE(m.payload->>'synthetic','false')<>'true')
      AND EXISTS(SELECT 1 FROM material_links l WHERE l.material_id=m.id AND l.confirmed
        AND ((l.subject_type='project' AND l.subject_id=ANY($3::text[])) OR (l.subject_type='company' AND l.subject_id=ANY($4::text[]))))
    ORDER BY m.id LIMIT $5`, [dataset, showSynthetic, projectIds, companyIds, RELATIONSHIP_GRAPH_LIMITS.materials + 1])).rows;
  bounded(publications.length, RELATIONSHIP_GRAPH_LIMITS.materials);
  if (!publications.length) return 0;
  const links = (await getPool().query<LinkRow>(`
    SELECT l.id,l.material_id,l.subject_type,l.subject_id,l.part_ids,l.legal_entity_id,l.valid_from::text,l.valid_to::text
    FROM material_links l WHERE l.confirmed AND l.material_id=ANY($1::text[])
      AND ((l.subject_type='project' AND l.subject_id=ANY($2::text[])) OR (l.subject_type='company' AND l.subject_id=ANY($3::text[])))
    ORDER BY l.id LIMIT $4`, [publications.map(publication => publication.id), projectIds, companyIds, RELATIONSHIP_GRAPH_LIMITS.materialLinks + 1])).rows;
  bounded(links.length, RELATIONSHIP_GRAPH_LIMITS.materialLinks);

  // Connected identity keys collapse adapter duplicates, captures/re-extractions and explicitly saved repost identity.
  // Titles and mentions never establish publication identity or attachment destinations.
  const parent = new Map<string, string>();
  const ownerByKey = new Map<string, string>();
  const keysById = new Map<string, string[]>();
  const find = (id: string): string => { let root = id; while (parent.get(root) !== root) root = parent.get(root)!; while (parent.get(id) !== id) { const next = parent.get(id)!; parent.set(id, root); id = next; } return root; };
  for (const publication of publications) {
    parent.set(publication.id, publication.id);
    const keys = [`record:${publication.id}`];
    if (publication.original_id) keys.push(`record:${publication.original_id}`);
    if (publication.url) { try { keys.push(`url:${canonicalUrl(publication.url)}`); } catch { /* Invalid retained URLs have no canonical URL identity. */ } }
    if (/^[a-f0-9]{64}$/iu.test(publication.raw_hash)) keys.push(`hash:${publication.raw_hash.toLowerCase()}`);
    keysById.set(publication.id, keys);
    for (const key of keys) {
      const previous = ownerByKey.get(key);
      if (previous) parent.set(find(publication.id), find(previous));
      else ownerByKey.set(key, publication.id);
    }
  }
  const groups = new Map<string, PublicationRow[]>();
  for (const publication of publications) { const root = find(publication.id); const group = groups.get(root) ?? []; group.push(publication); groups.set(root, group); }
  const linksByRoot = new Map<string, LinkRow[]>();
  for (const link of links) { const root = find(link.material_id); const group = linksByRoot.get(root) ?? []; group.push(link); linksByRoot.set(root, group); }
  let count = 0;
  for (const [root, publications] of groups) {
    const destinations = new Map<string, LinkRow[]>();
    for (const link of linksByRoot.get(root) ?? []) { const id = nodeId(link.subject_type, link.subject_id); const group = destinations.get(id) ?? []; group.push(link); destinations.set(id, group); }
    if (destinations.size <= 2) continue;
    const keys = publications.flatMap(publication => keysById.get(publication.id)!);
    const identity = keys.filter(key => key.startsWith('url:')).sort()[0] ?? keys.filter(key => key.startsWith('hash:')).sort()[0] ?? keys.filter(key => key.startsWith('record:')).sort()[0]!;
    const id = `publication:${digest(identity)}`;
    nodes.push({ id, kind: 'material', name: publications[0]!.title, destinationCount: destinations.size,
      sources: publications.map(publication => ({ materialId: publication.id, materialVersionId: publication.material_version_id, sourceVersionId: publication.source_version_id, sourceId: publication.source_id })) });
    for (const [destination, attachments] of destinations) edges.push({ id: `material_link:${digest(JSON.stringify([id, destination]))}`, kind: 'material_link', from: id, to: destination,
      links: attachments.map(link => ({ id: link.id, materialId: link.material_id, partIds: link.part_ids, legalEntityId: link.legal_entity_id, validFrom: link.valid_from, validTo: link.valid_to })) });
    count++;
  }
  return count;
}
