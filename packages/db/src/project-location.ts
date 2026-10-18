import { getActiveDatasetSql } from '../../config/src/index.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Geometry, Material, Project } from '../../domain/src/index.js';
import { validateGeometry } from '../../connectors/src/adapters/wfs.js';
import { getPool } from './client.js';

/** Validated display-only pairing; never a project identity or land-rights assertion. */
export interface ProjectPhaseSource {
  partId: string; partName: string;
  official: { materialId: string; sourceVersionId: string; sourceUrl: string };
  parcel: { materialId: string; sourceVersionId: string };
}
export interface ProjectLocation { point: Project['point']; calculatedMarker?: Geometry; phaseSources: ProjectPhaseSource[] }
const CALCULATED_POINT = 'postgis:ST_PointOnSurface:confirmed-land-parcel:';

const PHASE_AREA = 'geometry-phase-';
const sourceCitySchema = z.object({ id: z.union([z.string(), z.number()]).transform(String) });
const phaseQuerySchema = z.object({ partName: z.string().min(1), sourceVersionId: z.string(), sourceUrl: z.string() });
const phaseLinkSchema = z.object({
  projectId: z.string(), bridgeMaterialId: z.string(), bridgeSourceVersionId: z.string(),
  officialSourceVersionId: z.string(), notification: z.string().regex(/^KZ\d{2}VWE\d{8}$/iu), partName: z.string().min(1),
  scope: z.literal('common_participants_only'),
});
const phaseFactsSchema = z.object({
  warrantyNumber: z.string(), cadastralNumber: z.string(), parts: z.array(z.object({ name: z.string() })).length(1),
});
const bridgeFactsSchema = z.object({ documents: z.object({ items: z.array(z.string()) }) });
const bridgeChecksSchema = z.record(z.string(), z.object({
  status: z.string(), method: z.string(), subject: z.object({ type: z.string(), id: z.string() }).nullable(),
}));
const parcelCaptureSchema = z.object({
  target: z.object({ projectId: z.string() }), researchNativePhaseQuery: phaseQuerySchema,
  queryKind: z.literal('cadastral_number'), cadastralNumbers: z.array(z.string()).length(1),
  layer: z.object({ kind: z.literal('land_parcel'), cadastralProperty: z.string() }),
  publicFactsPermitted: z.literal(true),
  features: z.array(z.object({
    properties: z.record(z.string(), z.unknown()),
    geometry: z.object({ type: z.enum(['Polygon', 'MultiPolygon']), coordinates: z.unknown() }),
    originalGeometry: z.unknown().optional(),
  })).length(1),
  nativeCrs: z.string().nullable(),
});
const parcelKey = (value: unknown): string => typeof value === 'string' && /^\d{2}[-:]?\d{3}[-:]?\d{3}[-:]?\d{4}$/u.test(value)
  ? value.replace(/[-:]/gu, '') : '';

/** Derived display scope only: never establishes land rights or a whole-complex identity/link. */
function projectPhaseParcelAreas(project: Project, materials: readonly Material[], homeportalCity: string | null): ProjectPhaseSource[] {
  const phaseSources: ProjectPhaseSource[] = [];
  // Rebuild only this projection's areas: stale current evidence cannot leave an active boundary.
  for (const part of project.parts) part.geometries = part.geometries.filter(geometry => !geometry.id.startsWith(PHASE_AREA));
  if (project.redirectedTo || project.identityStatus !== 'confirmed' || !homeportalCity) return phaseSources;
  const today = new Date().toISOString().slice(0, 10);
  for (const parcel of materials) {
    const version = parcel.versions.find(version => version.id === parcel.currentVersionId);
    const capture = parcelCaptureSchema.safeParse(version?.metadata);
    if (parcel.sourceId !== 'egkn' || !version || !capture.success || capture.data.target.projectId !== project.id) continue;
    const query = capture.data.researchNativePhaseQuery;
    const officialCandidates = materials.filter(material => ['homeportal-search', 'homeportal-detail'].includes(material.sourceId)
      && material.url === query.sourceUrl && material.versions.some(version => version.id === material.currentVersionId && version.sourceVersionId === query.sourceVersionId));
    if (officialCandidates.length !== 1) continue;
    const official = officialCandidates[0]!;
    const officialVersion = official.versions.find(version => version.id === official.currentVersionId)!;
    // The notification bridge proves phase scope, not a different city's same-name object.
    const captureCity = sourceCitySchema.safeParse(officialVersion.metadata?.sourceCity);
    const currentCity = sourceCitySchema.safeParse(official.metadata.sourceCity);
    if (!captureCity.success || captureCity.data.id !== homeportalCity
      || currentCity.success && currentCity.data.id !== homeportalCity) continue;
    const link = phaseLinkSchema.safeParse(official.metadata.researchNativePhaseLink);
    const facts = phaseFactsSchema.safeParse(officialVersion.metadata?.sourceReported);
    if (!link.success || !facts.success || link.data.projectId !== project.id
      || link.data.officialSourceVersionId !== query.sourceVersionId || link.data.partName !== query.partName
      || facts.data.parts[0]!.name !== query.partName || facts.data.warrantyNumber.toUpperCase() !== link.data.notification.toUpperCase()) continue;
    const number = parcelKey(facts.data.cadastralNumber);
    const feature = capture.data.features[0]!;
    if (!number || parcelKey(capture.data.cadastralNumbers[0]) !== number
      || parcelKey(feature.properties[capture.data.layer.cadastralProperty]) !== number
      || !validateGeometry(feature.geometry).valid) continue;
    const bridge = materials.find(material => material.id === link.data.bridgeMaterialId);
    const bridgeVersion = bridge?.versions.find(version => version.id === bridge.currentVersionId);
    const checks = bridgeChecksSchema.safeParse(bridge?.metadata.identityChecks);
    const identity = checks.success ? checks.data[`project:${project.id}`] : undefined;
    const bridgeFacts = bridgeFactsSchema.safeParse(bridgeVersion?.metadata?.sourceReported);
    if (!bridge || bridge.sourceId !== 'krisha-projects' || !bridgeVersion
      || bridge.metadata.nativeIdentityVerified !== true || bridge.metadata.identityContentHash !== bridgeVersion.significantHash
      || bridgeVersion.sourceVersionId !== link.data.bridgeSourceVersionId
      || identity?.status !== 'matched' || identity.method !== 'programmatic' || identity.subject?.type !== 'project' || identity.subject.id !== project.id
      || !bridge.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id
        && (!link.validFrom || link.validFrom <= today) && (!link.validTo || link.validTo >= today))
      || !bridgeFacts.success || !bridgeFacts.data.documents.items.some(item =>
        (item.match(/\bKZ\d{2}VWE\d{8}\b/giu) ?? []).some(number => number.toUpperCase() === link.data.notification.toUpperCase()))) continue;
    const partId = `${project.id}-native-phase-${createHash('sha256').update(query.sourceUrl).digest('hex').slice(0, 16)}`;
    // No name-only binding to a manually curated or differently sourced part.
    let part = project.parts.find(part => part.id === partId);
    if (!part) {
      part = { id: partId, name: query.partName, stage: 'unknown', deadlines: [], bases: [], geometries: [] };
      project.parts.push(part);
    }
    const id = `${PHASE_AREA}${createHash('sha256').update(`${project.id}:${version.sourceVersionId}:${number}`).digest('hex').slice(0, 40)}`;
    part.geometries.push({
      id, kind: 'land_parcel', geojson: feature.geometry, sourceCrs: capture.data.nativeCrs ?? 'EPSG:4326',
      sourceId: parcel.sourceId, sourceVersionId: version.sourceVersionId, accuracy: 'official', relation: 'candidate',
      original: feature.originalGeometry ?? feature.geometry,
      method: `${query.partName}, участок ${facts.data.cadastralNumber} — границы отдельной очереди, не всего ЖК; права на землю не подтверждены`,
    });
    phaseSources.push({
      partId, partName: query.partName,
      official: { materialId: official.id, sourceVersionId: officialVersion.sourceVersionId, sourceUrl: query.sourceUrl },
      parcel: { materialId: parcel.id, sourceVersionId: version.sourceVersionId },
    });
  }
  return phaseSources;
}

/** One bounded batch for a card or catalogue page. Source geometries remain immutable observations. */
export async function selectProjectLocations(projects: readonly Project[], pendingMaterials: readonly Material[] = []): Promise<Map<string, ProjectLocation>> {
  const phaseSources = new Map<string, ProjectPhaseSource[]>();
  if (projects.length) {
    const ids = projects.map(project => project.id);
    const captures = await getPool().query<{ payload: Material }>(`SELECT m.payload FROM materials m WHERE m.dataset=${getActiveDatasetSql()} AND (
      (m.source_id='egkn' AND m.payload#>>'{metadata,target,projectId}'=ANY($1::text[]))
      OR (m.source_id IN ('homeportal-search','homeportal-detail') AND m.payload#>>'{metadata,researchNativePhaseLink,projectId}'=ANY($1::text[]))
      OR (m.source_id='krisha-projects' AND EXISTS(SELECT 1 FROM material_links l WHERE l.material_id=m.id AND l.subject_type='project' AND l.subject_id=ANY($1::text[]) AND l.confirmed)))`, [ids]);
    const materials = [...new Map([...captures.rows.map(row => row.payload), ...pendingMaterials].map(material => [material.id, material])).values()];
    const cities = await getPool().query<{ id: string; homeportal_city: string | null }>(
      `SELECT id,payload#>>'{externalIds,homeportal-search}' AS homeportal_city FROM regions WHERE id=ANY($1::text[])`,
      [[...new Set(projects.map(project => project.cityId))]]);
    const homeportalCities = new Map(cities.rows.map(city => [city.id, city.homeportal_city]));
    for (const project of projects) phaseSources.set(project.id, projectPhaseParcelAreas(project, materials, homeportalCities.get(project.cityId) ?? null));
  }
  const result = new Map<string, ProjectLocation>();
  const inputs = projects.map(project => {
    const managed = project.geometries.some(geometry => geometry.sourceVersionId && (geometry.kind === 'project_point' || geometry.kind === 'land_parcel' && geometry.relation === 'confirmed'));
    result.set(project.id, { point: managed ? null : project.point, phaseSources: phaseSources.get(project.id) ?? [] });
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
      WHERE m.dataset=${getActiveDatasetSql()} AND l.subject_id IN (SELECT id FROM projects_input)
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
    result.set(row.project_id, { ...result.get(row.project_id)!, point: row.coordinates, ...(parcel ? { calculatedMarker: {
      id: `calculated-point-${parcel.id}`, kind: 'project_point', geojson: { type: 'Point', coordinates: row.coordinates }, sourceCrs: 'EPSG:4326',
      sourceId: parcel.sourceId, sourceVersionId: parcel.sourceVersionId, accuracy: 'approximate', relation: 'confirmed',
      method: `${CALCULATED_POINT}${parcel.id}; расчётная метка внутри подтверждённого участка, не исходная точка портала`,
    } satisfies Geometry } : {}) });
  }
  return result;
}
