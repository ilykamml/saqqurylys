import { getConfig } from '../../config/src/index.js';
import { cityAliases } from '../../connectors/src/entity-match.js';
import {
  NEIGHBORHOOD_CATEGORIES,
  NEIGHBORHOOD_DEFAULT_RADIUS_METERS,
  NEIGHBORHOOD_MAX_RADIUS_METERS,
  neighborhoodDistanceMeters,
  neighborhoodPoint,
  publicNeighborhoodPlace,
} from '../../connectors/src/adapters/neighborhood.js';
import type { NeighborhoodCapture, NeighborhoodCategory, NeighborhoodGroup, ProjectNeighborhood } from '../../connectors/src/adapters/neighborhood.js';
import { getPool } from './client.js';

export type { NeighborhoodCategory, NeighborhoodPlace, NeighborhoodGroup, ProjectNeighborhood } from '../../connectors/src/adapters/neighborhood.js';

interface CaptureRow { metadata: Record<string, unknown> | null; observed_at: Date | string | null }

/** Public saved data only: no provider request, geocoder, AI invocation or work creation on a read. */
export async function readProjectNeighborhood(projectId: string): Promise<ProjectNeighborhood | null> {
  if (getConfig().demoMode) return null;
  const project = (await getPool().query<{ point: unknown; city: string }>(
    `SELECT p.payload->'point' AS point,p.payload->>'city' AS city FROM projects p
     WHERE p.id=$1 AND p.dataset='production' AND p.identity_status='confirmed' AND p.redirected_to IS NULL
       AND COALESCE(p.payload->>'synthetic','false')<>'true'
       AND EXISTS(SELECT 1 FROM regions region WHERE region.id=p.region_id AND region.public_enabled)
       AND EXISTS(SELECT 1 FROM regions city WHERE city.id=p.city_id AND city.public_enabled)`, [projectId])).rows[0];
  if (!project) return null;
  const captures = (await getPool().query<CaptureRow>(
    `SELECT COALESCE(mv.payload->'metadata',sv.payload->'metadata') AS metadata,
       COALESCE(sr.last_successful_check_at,sv.fetched_at) AS observed_at
     FROM material_links link
     JOIN materials m ON m.id=link.material_id AND m.dataset='production' AND m.rights='public'
     JOIN material_versions mv ON mv.id=m.current_version_id AND mv.material_id=m.id
     JOIN source_versions sv ON sv.id=mv.source_version_id
     JOIN source_records sr ON sr.id=sv.source_record_id AND sr.material_id=m.id AND sr.project_id=$1
     JOIN sources source ON source.id=m.source_id AND source.id=sv.source_id
     WHERE link.subject_type='project' AND link.subject_id=$1 AND link.confirmed
       AND COALESCE(m.payload->>'synthetic','false')<>'true'
       AND source.adapter_id='neighborhood-data'
       AND source.payload->'config'->>'publicFacts'='true'
       AND COALESCE(mv.payload->'metadata',sv.payload->'metadata')->>'publicFactsPermitted'='true'
       AND COALESCE(mv.payload->'metadata',sv.payload->'metadata')->'publicProjection'->>'kind'='facts'
     ORDER BY COALESCE(sr.last_successful_check_at,sv.fetched_at) DESC,mv.version DESC,m.id
     LIMIT 12`, [projectId])).rows;
  const savedPoint = neighborhoodPoint(project.point);
  const result: ProjectNeighborhood = { projectId, center: savedPoint, radiusMeters: NEIGHBORHOOD_DEFAULT_RADIUS_METERS,
    groups: NEIGHBORHOOD_CATEGORIES.map(category => ({ category, status: 'not_collected', updatedAt: null, places: [] })) };
  const selected: Partial<Record<NeighborhoodCategory, true>> = {};
  let radiusSelected = false;
  for (const row of captures) {
    const value = row.metadata?.neighborhood;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const capture = value as Partial<NeighborhoodCapture>;
    if (capture.schemaVersion !== 1 || capture.relation !== 'project_surroundings' || capture.projectIdentityClaim !== false
      || capture.projectId !== projectId || !capture.category || !NEIGHBORHOOD_CATEGORIES.includes(capture.category)
      || selected[capture.category] || !capture.city || !cityAliases(project.city).includes(capture.city)
      || capture.coverageComplete !== false || !Array.isArray(capture.places) || capture.places.length > 600
      || !Array.isArray(capture.datasets) || capture.datasets.length > 2
      || typeof capture.radiusMeters !== 'number' || !Number.isFinite(capture.radiusMeters) || capture.radiusMeters < 100 || capture.radiusMeters > NEIGHBORHOOD_MAX_RADIUS_METERS
      || capture.status !== 'available' && capture.status !== 'unavailable') continue;
    const capturePoint = neighborhoodPoint(capture.center);
    if (capture.center !== null && !capturePoint || savedPoint && (!capturePoint || neighborhoodDistanceMeters(savedPoint, capturePoint) > 1)) continue;
    if (!radiusSelected) {
      result.center = savedPoint ?? capturePoint;
      result.radiusMeters = capture.radiusMeters;
      radiusSelected = true;
    }
    // A radius or source point change requires a new collection; never combine differently scoped snapshots.
    if (capture.radiusMeters !== result.radiusMeters || Boolean(capturePoint) !== Boolean(result.center)
      || capturePoint && result.center && neighborhoodDistanceMeters(capturePoint, result.center) > 1) continue;
    const observed = row.observed_at instanceof Date ? row.observed_at : new Date(row.observed_at ?? capture.observedAt ?? '');
    if (!Number.isFinite(observed.getTime())) continue;
    const observedAt = observed.toISOString();
    const places = capture.places.flatMap(value => {
      const place = publicNeighborhoodPlace(value, capture.category!, result.center, result.radiusMeters, observedAt);
      return place ? [place] : [];
    }).sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) || a.id.localeCompare(b.id));
    const group: NeighborhoodGroup = { category: capture.category, status: capture.status, updatedAt: observedAt, places };
    result.groups[result.groups.findIndex(candidate => candidate.category === capture.category)] = group;
    selected[capture.category] = true;
  }
  return result;
}
