import type { Geometry, Material, Project } from '../../domain/src/index.js';
import { validateGeometry } from '../../connectors/src/adapters/wfs.js';
import { getPool } from './client.js';

export interface ProjectLocation { point: Project['point']; calculatedMarker?: Geometry }
const CALCULATED_POINT = 'postgis:ST_PointOnSurface:confirmed-land-parcel:';

/** One bounded batch for a card or catalogue page. Source geometries remain immutable observations. */
export async function selectProjectLocations(projects: readonly Project[], pendingMaterials: readonly Material[] = []): Promise<Map<string, ProjectLocation>> {
  const result = new Map<string, ProjectLocation>();
  const inputs = projects.map(project => {
    const managed = project.geometries.some(geometry => geometry.sourceVersionId && (geometry.kind === 'project_point' || geometry.kind === 'land_parcel' && geometry.relation === 'confirmed'));
    result.set(project.id, { point: managed ? null : project.point });
    return { id: project.id, cityId: project.cityId, regionId: project.regionId,
      geometries: project.geometries.filter(geometry => geometry.sourceVersionId && geometry.relation === 'confirmed' && !geometry.method.startsWith(CALCULATED_POINT)
        && (geometry.kind === 'project_point' && geometry.geojson.type === 'Point' || geometry.kind === 'land_parcel' && geometry.accuracy === 'official' && /^(?:Multi)?Polygon$/u.test(geometry.geojson.type))
        && validateGeometry(geometry.geojson).valid)
        .map(({ id, kind, sourceId, sourceVersionId, geojson }) => ({ id, kind, sourceId, sourceVersionId, geojson })) };
  });
  if (!inputs.some(project => project.geometries.length)) return result;
  const pending = pendingMaterials.flatMap(material => {
    const version = material.versions.find(version => version.id === material.currentVersionId);
    return version ? [{ materialId: material.id, sourceId: material.sourceId, sourceVersionId: version.sourceVersionId,
      sourceCity: version.metadata?.sourceCity ?? material.metadata.sourceCity, links: material.links }] : [];
  });
  const rows = await getPool().query<{ project_id: string; geometry_id: string; calculated: boolean; coordinates: Project['point'] }>(`
    WITH projects_input AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS p(id text,"cityId" text,"regionId" text,geometries jsonb)
    ), geometry_input AS (
      SELECT p.id AS project_id,g.* FROM projects_input p,
        jsonb_to_recordset(p.geometries) AS g(id text,kind text,"sourceId" text,"sourceVersionId" text,geojson jsonb)
    ), pending AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS c("materialId" text,"sourceId" text,"sourceVersionId" text,"sourceCity" jsonb,links jsonb)
    ), scopes AS (
      SELECT l.subject_id AS project_id,v.source_version_id,m.source_id,v.payload#>>'{metadata,sourceCity,id}' AS source_city
      FROM materials m JOIN material_versions v ON v.id=m.current_version_id
      JOIN material_links l ON l.material_id=m.id AND l.subject_type='project' AND l.confirmed AND cardinality(l.part_ids)=0
      WHERE m.dataset='production' AND l.subject_id IN (SELECT id FROM projects_input)
        AND v.source_version_id IN (SELECT "sourceVersionId" FROM geometry_input)
        AND NOT EXISTS(SELECT 1 FROM pending c WHERE c."materialId"=m.id)
        AND (l.valid_from IS NULL OR l.valid_from<=CURRENT_DATE) AND (l.valid_to IS NULL OR l.valid_to>=CURRENT_DATE)
      UNION ALL
      SELECT l.subject->>'id',c."sourceVersionId",c."sourceId",c."sourceCity"->>'id'
      FROM pending c,jsonb_to_recordset(c.links) AS l(subject jsonb,"partIds" jsonb,confirmed boolean,"validFrom" date,"validTo" date)
      WHERE l.confirmed AND l.subject->>'type'='project' AND jsonb_array_length(l."partIds")=0
        AND (l."validFrom" IS NULL OR l."validFrom"<=CURRENT_DATE) AND (l."validTo" IS NULL OR l."validTo">=CURRENT_DATE)
    ), admitted AS (
      SELECT DISTINCT g.project_id,g.id,g.kind,g."sourceId",ST_SetSRID(ST_GeomFromGeoJSON(g.geojson),4326) AS geom
      FROM geometry_input g JOIN scopes s ON s.project_id=g.project_id AND s.source_version_id=g."sourceVersionId" AND s.source_id=g."sourceId"
      JOIN projects_input p ON p.id=g.project_id JOIN regions city ON city.id=p."cityId" AND city.parent_id=p."regionId"
      WHERE s.source_id NOT IN ('homeportal-search','homeportal-detail','homeportal-flagged') OR s.source_city IS NULL
        OR city.payload#>>'{externalIds,homeportal-search}' IS NULL OR s.source_city=city.payload#>>'{externalIds,homeportal-search}'
    ), valid AS (
      SELECT * FROM admitted WHERE ST_IsValid(geom)
    ), parcels AS (
      SELECT * FROM valid WHERE kind='land_parcel'
    ), eligible_points AS (
      SELECT p.* FROM valid p WHERE p.kind='project_point' AND (
        NOT EXISTS(SELECT 1 FROM parcels parcel WHERE parcel.project_id=p.project_id)
        OR EXISTS(SELECT 1 FROM parcels parcel WHERE parcel.project_id=p.project_id AND ST_Covers(parcel.geom,p.geom)))
    ), selected_points AS (
      SELECT DISTINCT ON (project_id) project_id,id,geom FROM eligible_points
      ORDER BY project_id,CASE "sourceId" WHEN 'homeportal-detail' THEN 0 WHEN 'homeportal-search' THEN 1 WHEN 'krisha-projects' THEN 2 ELSE 3 END,id
    ), selected_parcels AS (
      SELECT DISTINCT ON (project_id) project_id,id,geom FROM parcels
      WHERE NOT EXISTS(SELECT 1 FROM selected_points point WHERE point.project_id=parcels.project_id)
      ORDER BY project_id,ST_Area(geom::geography) DESC,id
    )
    SELECT project_id,id AS geometry_id,false AS calculated,ST_AsGeoJSON(geom,15)::jsonb->'coordinates' AS coordinates FROM selected_points
    UNION ALL
    SELECT project_id,id,true,ST_AsGeoJSON(ST_PointOnSurface(geom),15)::jsonb->'coordinates' FROM selected_parcels`,
  [JSON.stringify(inputs), JSON.stringify(pending)]);
  for (const row of rows.rows) {
    const project = projects.find(project => project.id === row.project_id)!;
    const parcel = row.calculated ? project.geometries.find(geometry => geometry.id === row.geometry_id)! : undefined;
    result.set(row.project_id, { point: row.coordinates, ...(parcel ? { calculatedMarker: {
      id: `calculated-point-${parcel.id}`, kind: 'project_point', geojson: { type: 'Point', coordinates: row.coordinates }, sourceCrs: 'EPSG:4326',
      sourceId: parcel.sourceId, sourceVersionId: parcel.sourceVersionId, accuracy: 'approximate', relation: 'confirmed',
      method: `${CALCULATED_POINT}${parcel.id}; расчётная метка внутри подтверждённого участка, не исходная точка портала`,
    } satisfies Geometry } : {}) });
  }
  return result;
}
