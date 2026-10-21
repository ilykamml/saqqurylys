import type { Actor } from '../../domain/src/index.js';
import { getActiveDataset } from '../../config/src/index.js';
import { getPool } from './client.js';
import { DataError, getMaterial, getProject, getReport } from './service.js';

export interface ViewTarget { kind: 'assessment' | 'material'; subjectId: string; versionId: string }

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
