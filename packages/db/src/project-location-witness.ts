import { getActiveDatasetSql } from '../../config/src/index.js';
import { deriveProjectLocationWitnesses, type ProjectLocationSource, type ProjectLocationWitness } from '../../connectors/src/project-location.js';
import type { Provenance, SourceTarget } from '../../connectors/src/types.js';
import { getPool } from './client.js';

/** Reload current independent captures, not a queued alias or a prior identity verdict. */
export async function loadProjectLocationWitnesses(target?: SourceTarget): Promise<ProjectLocationWitness[]> {
  if (!target?.projectId || !target.projectName || !target.city || !target.address) return [];
  const rows = await getPool().query<{ material_id: string; source_id: string; source_version_id: string; raw_hash: string;
    source_raw_hash: string; source_url: string; provenance: Provenance[]; manual: boolean | null }>(`
    SELECT DISTINCT m.id AS material_id,m.source_id,sv.id AS source_version_id,
      v.payload->>'rawHash' AS raw_hash,sv.payload->>'rawHash' AS source_raw_hash,
      CASE WHEN m.source_id IN ('homeportal-search','homeportal-detail')
        THEN sv.payload#>>'{metadata,provenance,0,sourceUrl}' ELSE sv.payload->>'url' END AS source_url,
      sv.payload#>'{metadata,provenance}' AS provenance,sv.payload#>>'{metadata,manual}'='true' AS manual
    FROM material_links l JOIN materials m ON m.id=l.material_id
    JOIN material_versions v ON v.id=m.current_version_id
    JOIN source_versions sv ON sv.id=v.source_version_id AND sv.source_id=m.source_id
    JOIN sources s ON s.id=m.source_id JOIN projects p ON p.id=l.subject_id AND p.dataset=m.dataset
    LEFT JOIN regions city ON city.id=p.city_id LEFT JOIN regions region ON region.id=p.region_id
    WHERE m.dataset=${getActiveDatasetSql()} AND l.subject_type='project' AND l.subject_id=$1 AND l.confirmed
      AND cardinality(l.part_ids)=0 AND p.identity_status='confirmed' AND p.redirected_to IS NULL
      AND (l.valid_from IS NULL OR l.valid_from<=CURRENT_DATE) AND (l.valid_to IS NULL OR l.valid_to>=CURRENT_DATE)
      AND s.enabled AND sv.status='available' AND v.extraction_status IN ('ready','partial')
      AND m.source_id IN ('homeportal-search','homeportal-detail','krisha-projects')
      AND (m.source_id='krisha-projects' OR (city.parent_id=p.region_id
        AND v.payload#>>'{metadata,sourceCity,id}'=city.payload#>>'{externalIds,homeportal-search}'
        AND (region.payload#>>'{externalIds,homeportal-search}' IS NULL
          OR v.payload#>>'{metadata,sourceRegion,id}'=region.payload#>>'{externalIds,homeportal-search}')))
    ORDER BY m.id LIMIT 100`, [target.projectId]);
  const sources: ProjectLocationSource[] = rows.rows.flatMap(row => !Array.isArray(row.provenance) ? [] : [{
    materialId: row.material_id, sourceId: row.source_id, sourceVersionId: row.source_version_id,
    rawHash: row.raw_hash, sourceRawHash: row.source_raw_hash, sourceUrl: row.source_url,
    enabled: true, status: 'available', current: true, wholeProjectLink: true, manual: row.manual === true,
    provenance: row.provenance.filter(proof => !!proof && typeof proof.sourceUrl === 'string' && typeof proof.locator === 'string'
      && typeof proof.quote === 'string'),
  }]);
  return deriveProjectLocationWitnesses(target, sources);
}
