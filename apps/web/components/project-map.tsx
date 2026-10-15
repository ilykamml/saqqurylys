"use client";

import { useEffect, useRef, useState } from "react";
import type { FeatureCollection, Geometry as GeoJsonGeometry } from "geojson";
import type { Map as MapLibreMap } from "maplibre-gl";
import type { MapGeometryView, MapItemView } from "@saq/ui";
import { dictionary, href, label, type Language } from "../lib/i18n";

const geometryColors: Record<MapGeometryView["kind"], string> = { project_point: "#175480", land_parcel: "#2d7b4b", building_footprint: "#6c4190", cadastral_quarter: "#8f6a25", planning_element: "#277e87", inferred_construction_zone: "#b8522b" };

export function ProjectMap({ items, lang, styleUrl }: { items: MapItemView[]; lang: Language; styleUrl?: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [tilesFailed, setTilesFailed] = useState(false);
  const t = dictionary(lang);
  useEffect(() => {
    if (!container.current) return;
    let disposed = false;
    let map: MapLibreMap | undefined;
    const element = container.current;
    const features: FeatureCollection = { type: "FeatureCollection", features: items.flatMap(item => item.geometries.map(geometry => ({ type: "Feature" as const, id: geometry.id, properties: { projectId: item.id, name: item.name, kind: geometry.kind, accuracy: geometry.accuracy, method: geometry.method, source: geometry.sourceId, relation: geometry.relation, color: geometryColors[geometry.kind] }, geometry: geometry.geojson as GeoJsonGeometry }))) };
    void import("maplibre-gl").then(maplibre => {
      if (disposed) return;
      try {
        // Bundled import.meta.url is not an HTTP URL, so MapLibre 6 cannot discover its worker.
        maplibre.setWorkerUrl(new URL("/map-assets/maplibre-gl-worker.mjs", window.location.origin).href);
        map = new maplibre.Map({ container: element, style: styleUrl || { version: 8, sources: {}, layers: [{ id: "background", type: "background", paint: { "background-color": "#e9eef1" } }] }, center: [0, 0], zoom: 1, attributionControl: { compact: false } });
        map.addControl(new maplibre.NavigationControl({ showCompass: false }), "top-right");
        map.on("error", () => { if (!disposed && styleUrl) setTilesFailed(true); });
        let loaded = false;
        const addGeometry = () => {
          if (!map || disposed || loaded) return;
          loaded = true;
          map.addSource("projects", { type: "geojson", data: features, attribution: lang === "kz" ? "SAQ QURYLYS: геометрия дереккөзі нысан есебінде" : "SAQ QURYLYS: происхождение геометрии в отчете объекта" });
          map.addLayer({ id: "project-area", type: "fill", source: "projects", filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], paint: { "fill-color": ["get", "color"], "fill-opacity": .18 } });
          map.addLayer({ id: "project-border", type: "line", source: "projects", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": ["get", "color"], "line-width": 2, "line-dasharray": [3, 2] } });
          map.addLayer({ id: "project-point", type: "circle", source: "projects", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 7, "circle-color": ["get", "color"], "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
          const bounds = new maplibre.LngLatBounds();
          const addCoordinates = (value: unknown): void => {
            if (!Array.isArray(value)) return;
            if (value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number" && Number.isFinite(value[0]) && Number.isFinite(value[1]) && Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90) bounds.extend([value[0], value[1]]);
            else value.forEach(addCoordinates);
          };
          for (const item of items) for (const geometry of item.geometries) addCoordinates(geometry.geojson.coordinates);
          if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 55, maxZoom: 14, duration: 0 });
          for (const layer of ["project-area", "project-border", "project-point"]) {
            map.on("mouseenter", layer, () => { if (map) map.getCanvas().style.cursor = "pointer"; });
            map.on("mouseleave", layer, () => { if (map) map.getCanvas().style.cursor = ""; });
            map.on("click", layer, event => {
              if (!map) return;
              const feature = event.features?.[0];
              if (!feature?.properties) return;
              const properties = feature.properties;
              const content = document.createElement("div");
              const link = document.createElement("a");
              link.href = href(`/projects/${encodeURIComponent(String(properties.projectId))}`, lang);
              link.textContent = String(properties.name);
              const description = document.createElement("p");
              description.textContent = `${label(String(properties.kind), lang)}. ${label(String(properties.accuracy), lang)}. ${String(properties.method)}. ${t.source}: ${String(properties.source)}. ${label(String(properties.relation), lang)}.`;
              content.append(link, description);
              new maplibre.Popup().setLngLat(event.lngLat).setDOMContent(content).addTo(map);
            });
          }
        };
        map.once("load", addGeometry);
        // A remote basemap failure must not hide the locally stored geometries.
        if (styleUrl) map.once("error", () => { if (!map || loaded || disposed) return; map.setStyle({ version: 8, sources: {}, layers: [{ id: "background", type: "background", paint: { "background-color": "#e9eef1" } }] }); map.once("style.load", addGeometry); });
      } catch { if (!disposed) setUnavailable(true); }
    }).catch(() => { if (!disposed) setUnavailable(true); });
    return () => { disposed = true; map?.remove(); };
  }, [items, lang, styleUrl, t.source]);
  return <section aria-label={t.map}><p>{styleUrl ? t.onlineMap : t.offlineMap}</p><div className="map-frame"><div ref={container} className="map-canvas" aria-label={t.map} />{unavailable && <p className="map-status" role="status">{t.mapUnavailable}</p>}{tilesFailed && <p className="map-status" role="status">{t.onlineTilesFailed}</p>}</div><h3>{t.mapLegend}</h3><ul className="map-legend">{Object.entries(geometryColors).map(([kind, color]) => <li key={kind}><span style={{ "--swatch": color } as React.CSSProperties} aria-hidden="true" />{label(kind, lang)}</li>)}</ul><p className="notice">{t.geometryWarning}</p><details><summary>{t.details}</summary>{items.map(item => <div key={item.id}><h3><a href={href(`/projects/${encodeURIComponent(item.id)}`, lang)}>{item.name}</a></h3>{item.geometries.length ? <ul>{item.geometries.map(geometry => <li key={geometry.id}>{label(geometry.kind, lang)} — {label(geometry.accuracy, lang)}, {geometry.method}, {t.source}: {geometry.sourceId}, {label(geometry.relation, lang)}</li>)}</ul> : <p>{t.noCoordinates}</p>}</div>)}</details></section>;
}
