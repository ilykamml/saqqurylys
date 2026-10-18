import type { Actor } from '../../domain/src/index.js';
import { getActiveDataset } from '../../config/src/index.js';
import { getPool } from './client.js';
import { DataError, getMaterial, getProject, getReport } from './service.js';
import { isServiceNavigationLink } from '../../connectors/src/adapters/public-web-links.js';

export interface ViewTarget { kind: 'assessment' | 'material'; subjectId: string; versionId: string }
export interface UnseenUpdates { assessment: boolean; material: boolean }

function requireActor(actor: Actor): void {
  if (!actor?.id || !['analyst', 'admin'].includes(actor.role)) throw new DataError('Требуется учетная запись сотрудника', 403);
}

/** Called only after the web boundary verifies a server-issued opening token. Additive exact-version rows never move a cursor backwards. */
export async function recordViewedVersion(actor: Actor, target: ViewTarget): Promise<void> {
  requireActor(actor);
  let exists = false;
  if (target.kind === 'material') {
    const material = await getMaterial(target.subjectId, { versionId: target.versionId });
    exists = !!material?.versions.some(version => version.id === target.versionId);
  } else if (target.kind === 'assessment') {
    const project = await getProject(target.subjectId);
    if (project) {
      const report = await getReport(target.versionId);
      exists = !!report && report.subject.type === 'project' && report.subject.id === project.id
        || project.risk?.id === target.versionId;
    }
  }
  if (!exists) throw new DataError('Версия не найдена', 404);
  await getPool().query(`INSERT INTO analyst_view_receipts(actor_id,dataset,kind,subject_id,version_id)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
  [actor.id, getActiveDataset(), target.kind, target.subjectId, target.versionId]);
}

/** A separate, actor-scoped overlay: never persist personal flags in project/material DTOs. */
export async function getUnseenProjectUpdates(actor: Actor, projectIds: string[]): Promise<Record<string, UnseenUpdates>> {
  requireActor(actor);
  if (!projectIds.length) return {};
  const result = await getPool().query<{ id: string; assessment: boolean; materials: { direct: boolean; superseded: unknown; url: string | null; title: string }[] }>(`
    SELECT p.id,
      (COALESCE(p.payload#>>'{report,report,id}',p.payload#>>'{risk,id}') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM analyst_view_receipts r WHERE r.actor_id=$1 AND r.dataset=p.dataset
          AND r.kind='assessment' AND r.subject_id=p.id
          AND r.version_id=COALESCE(p.payload#>>'{report,report,id}',p.payload#>>'{risk,id}')
      )) AS assessment,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object('direct',COALESCE(p.payload->'materialIds' ? m.id,false),
          'superseded',m.payload#>'{metadata,supersededByMaterialId}','url',m.payload->>'url','title',m.payload->>'title'))
        FROM materials m WHERE m.dataset=p.dataset AND m.current_version_id IS NOT NULL
          AND (p.payload->'materialIds' ? m.id OR EXISTS (
            SELECT 1 FROM jobs j WHERE j.dataset=p.dataset
              AND j.payload#>>'{payload,operation}'='research-request'
              AND j.payload#>>'{payload,projectId}'=p.id
              AND j.payload#>'{result,materialIds}' ? m.id
          )) AND NOT EXISTS (
            SELECT 1 FROM analyst_view_receipts r WHERE r.actor_id=$1 AND r.dataset=p.dataset
              AND r.kind='material' AND r.subject_id=m.id AND r.version_id=m.current_version_id
          )
      ),'[]'::jsonb) AS materials
    FROM projects p WHERE p.dataset=$2 AND p.id=ANY($3::text[])`, [actor.id, getActiveDataset(), projectIds]);
  return Object.fromEntries(result.rows.map(row => [row.id, {
    assessment: row.assessment,
    material: row.materials.some(material => !material.superseded
      && (material.direct || !isServiceNavigationLink(material.url ?? '', material.title))),
  }]));
}
