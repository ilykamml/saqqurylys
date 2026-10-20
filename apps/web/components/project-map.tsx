"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { FeatureCollection, Geometry as GeoJsonGeometry } from "geojson";
import type { Map as MapLibreMap, Marker, StyleSpecification } from "maplibre-gl";
import type { MapGeometryView, MapItemView } from "@saq/ui";
import type { NeighborhoodCategory, ProjectNeighborhood } from "@saq/db";
import { dictionary, href, label, type Language } from "../lib/i18n";
import { DEFAULT_MAP_STYLE, documentaryMapStyle, emptyMapStyle } from "../lib/map-style";
import { CompareToggle } from "./comparison-selection";
import { Icon, ProjectCover, Score } from "./document-ui";
import { animateMotion, moveIn } from "./motion";
import { trackProjectEntry } from "./project-return-link";

const geometryColors: Record<MapGeometryView["kind"], string> = { project_point: "#8b2539", land_parcel: "#9b7752", building_footprint: "#8b2539", cadastral_quarter: "#a49576", planning_element: "#71877b", inferred_construction_zone: "#b18b69" };
export interface ProjectMapItem extends MapItemView { address?: string; company?: string; companyId?: string | null; point?: [number, number] | null; image?: string | null; score?: number | null; zone?: string | null; unknownCount?: number; stage?: string }
const neighborhoodIconPaths: Record<NeighborhoodCategory, string> = {
  school: "M3 10 12 4l9 6M5 9v11h14V9M10 20v-6h4v6M8 11h.01M16 11h.01M12 8h.01",
  hospital: "M9 3h6v6h6v6h-6v6H9v-6H3V9h6Z",
  social_construction: "M4 21h8M8 21V3l12 4H4M8 11h9M17 7v8l2 2-2 2-2-2",
};

export function NeighborhoodIcon({ category }: { category: NeighborhoodCategory }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={neighborhoodIconPaths[category]} /></svg>;
}

function coordinates(value: unknown, add: (coordinate: [number, number]) => void): void {
  if (!Array.isArray(value)) return;
  if (value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number" && Number.isFinite(value[0]) && Number.isFinite(value[1]) && Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90) add([value[0], value[1]]);
  else value.forEach(child => coordinates(child, add));
}

export function ProjectMap({ items, lang, styleUrl, catalogue = false, from, initialSelectedId, neighborhood, neighborhoodCategory, selectedPlaceId, onPlaceSelect }: { items: ProjectMapItem[]; lang: Language; styleUrl?: string; catalogue?: boolean; from?: string; initialSelectedId?: string; neighborhood?: ProjectNeighborhood | null; neighborhoodCategory?: NeighborhoodCategory; selectedPlaceId?: string | null; onPlaceSelect?: (id: string) => void }) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const libraryRef = useRef<typeof import("maplibre-gl") | null>(null);
  const markerRefs = useRef<{ id: string; marker: Marker; body: HTMLSpanElement; animation: Animation | undefined }[]>([]);
  const placeMarkerRefs = useRef<{ id: string; category: NeighborhoodCategory; marker: Marker }[]>([]);
  const panel = useRef<HTMLElement>(null);
  const selectRef = useRef<(id: string) => void>(() => {});
  const placeSelectRef = useRef(onPlaceSelect);
  const focusedProject = useRef<string | null>(null);
  const cameraKey = items.map(item => item.id).join(",");
  const storedCamera = typeof window === "undefined" ? null : window.history.state?.catalogueCamera as { key: string; camera: { center: [number, number]; zoom: number; bearing: number; pitch: number } } | undefined;
  const camera = useRef(storedCamera?.key === cameraKey ? storedCamera.camera : null);
  // Server refreshes recreate arrays even when all persisted map data is unchanged.
  const mapDataKey = JSON.stringify([items, neighborhood]);
  const [selectedId, setSelectedId] = useState<string | null>(items.some(item => item.id === initialSelectedId) ? initialSelectedId! : items.length === 1 ? items[0]!.id : null);
  const [unavailable, setUnavailable] = useState(false);
  const [tilesFailed, setTilesFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const t = dictionary(lang);
  const selected = items.find(item => item.id === selectedId);
  const noCoordinates = items.filter(item => !item.point && !item.geometries.length);
  selectRef.current = id => setSelectedId(id);
  placeSelectRef.current = onPlaceSelect;
  const returnLocation = new URL(from ?? "/", "https://catalogue.invalid");
  if (selectedId) returnLocation.searchParams.set("selected", selectedId);
  else returnLocation.searchParams.delete("selected");
  const projectHref = (id: string) => href(`/projects/${encodeURIComponent(id)}`, lang, catalogue && from ? { from: `${returnLocation.pathname}${returnLocation.search}` } : {});

  useEffect(() => {
    if (!catalogue) return;
    const restore = () => {
      const id = new URL(window.location.href).searchParams.get("selected");
      setSelectedId(items.some(item => item.id === id) ? id : items.length === 1 ? items[0]!.id : null);
    };
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [catalogue, items, initialSelectedId]);

  useEffect(() => {
    if (!catalogue) return;
    const location = new URL(window.location.href);
    if (selectedId) location.searchParams.set("selected", selectedId);
    else location.searchParams.delete("selected");
    window.history.replaceState(window.history.state, "", location);
  }, [catalogue, selectedId]);

  useEffect(() => {
    if (!container.current) return;
    const controller = new AbortController();
    let disposed = false;
    let map: MapLibreMap | undefined;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const stopMotion = () => { if (media.matches) map?.stop(); };
    media.addEventListener("change", stopMotion);
    const element = container.current;
    setReady(false); setUnavailable(false); setTilesFailed(false);
    const features: FeatureCollection = { type: "FeatureCollection", features: items.flatMap(item => item.geometries.map(geometry => ({ type: "Feature" as const, id: geometry.id, properties: { projectId: item.id, name: item.name, kind: geometry.kind, accuracy: geometry.accuracy, source: geometry.sourceId, relation: geometry.relation, color: geometryColors[geometry.kind] }, geometry: geometry.geojson as GeoJsonGeometry }))) };
    void (async () => {
      // Optional map code must never block hydration of the page and its tabs.
      const maplibre = await import("maplibre-gl");
      if (disposed) return;
      libraryRef.current = maplibre;
      let style: StyleSpecification;
      try {
        let response = await fetch(styleUrl || DEFAULT_MAP_STYLE, { signal: controller.signal });
        if (!response.ok) throw new Error("Map style unavailable");
        let received = await response.json() as StyleSpecification;
        if (styleUrl && !Object.values(received.sources).some(source => source.type === "vector")) {
          response = await fetch(DEFAULT_MAP_STYLE, { signal: controller.signal });
          if (!response.ok) throw new Error("Vector map style unavailable");
          received = await response.json() as StyleSpecification;
        }
        if (received.version !== 8 || !Array.isArray(received.layers)) throw new Error("Unsupported map style");
        style = documentaryMapStyle(received, lang);
      } catch (error) {
        if (controller.signal.aborted) return;
        style = emptyMapStyle;
        setTilesFailed(true);
      }
      if (disposed) return;
      maplibre.setWorkerUrl(new URL("/map-assets/maplibre-gl-worker.mjs", window.location.origin).href);
      map = new maplibre.Map({ container: element, style, center: [82.61, 49.96], zoom: 11, ...(catalogue ? camera.current : null), attributionControl: { compact: true }, cooperativeGestures: !catalogue });
      mapRef.current = map;
      if (catalogue) map.on("moveend", () => {
        if (!map || disposed) return;
        const center = map.getCenter();
        const saved = { key: cameraKey, camera: { center: [center.lng, center.lat] as [number, number], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() } };
        window.history.replaceState({ ...window.history.state, catalogueCamera: saved }, "", window.location.href);
      });
      map.addControl(new maplibre.NavigationControl({ showCompass: false }), "top-right");
      let geometryLoaded = false;
      const addGeometry = () => {
        if (!map || disposed || geometryLoaded) return;
        geometryLoaded = true;
        map.addSource("projects", { type: "geojson", data: features, attribution: "SAQ QURYLYS" });
        map.addLayer({ id: "project-area", type: "fill", source: "projects", filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], paint: { "fill-color": ["get", "color"], "fill-opacity": ["case", ["==", ["get", "kind"], "building_footprint"], .45, .16] } });
        map.addLayer({ id: "project-border-confirmed", type: "line", source: "projects", filter: ["all", ["!=", ["geometry-type"], "Point"], ["==", ["get", "relation"], "confirmed"], ["!=", ["get", "kind"], "inferred_construction_zone"]], paint: { "line-color": ["get", "color"], "line-width": 2.5 } });
        map.addLayer({ id: "project-border-candidate", type: "line", source: "projects", filter: ["all", ["!=", ["geometry-type"], "Point"], ["any", ["!=", ["get", "relation"], "confirmed"], ["==", ["get", "kind"], "inferred_construction_zone"]]], paint: { "line-color": ["get", "color"], "line-width": 2, "line-dasharray": [3, 2] } });
        map.addLayer({ id: "project-selected", type: "line", source: "projects", filter: ["all", ["==", ["get", "projectId"], ""], ["!=", ["geometry-type"], "Point"], ["==", ["get", "relation"], "confirmed"], ["!=", ["get", "kind"], "inferred_construction_zone"]], paint: { "line-color": "#8b2539", "line-width": 4, "line-opacity": .85 } });
        for (const group of neighborhood?.groups ?? []) {
          for (const place of group.places) {
            if (!place.point) continue;
            const button = document.createElement("button");
            button.type = "button"; button.className = "map-place-marker"; button.dataset.category = place.category;
            const description = [place.name, place.address].filter(Boolean).join(", ");
            button.setAttribute("aria-label", description); button.title = description;
            button.setAttribute("aria-controls", "selected-neighborhood-place");
            const body = document.createElement("span"); body.className = "map-place-marker-body";
            const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
            icon.setAttribute("viewBox", "0 0 24 24"); icon.setAttribute("fill", "none"); icon.setAttribute("stroke", "currentColor"); icon.setAttribute("stroke-width", "1.6"); icon.setAttribute("stroke-linecap", "round"); icon.setAttribute("stroke-linejoin", "round"); icon.setAttribute("aria-hidden", "true");
            const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
            path.setAttribute("d", neighborhoodIconPaths[place.category]); icon.append(path); body.append(icon); button.append(body);
            button.addEventListener("click", () => placeSelectRef.current?.(place.id));
            const marker = new maplibre.Marker({ element: button, anchor: "center" }).setLngLat(place.point).addTo(map);
            placeMarkerRefs.current.push({ id: place.id, category: place.category, marker });
          }
        }
        const bounds = new maplibre.LngLatBounds();
        for (const item of items) {
          if (item.point) bounds.extend(item.point);
          for (const geometry of item.geometries) coordinates(geometry.geojson.coordinates, point => bounds.extend(point));
          let point = item.point;
          if (!point) {
            const storedPoint = item.geometries.find(geometry => geometry.kind === "project_point" && geometry.geojson.type === "Point");
            if (storedPoint) coordinates(storedPoint.geojson.coordinates, value => { point = value; });
          }
          if (!point) continue;
          const marker = document.createElement("button");
          marker.type = "button"; marker.className = "map-marker"; marker.setAttribute("aria-label", `${lang === "kz" ? "Тұрғын үй кешені" : "Жилой комплекс"}: ${item.name}`);
          marker.dataset.photo = String(!!item.image);
          const body = document.createElement("span"); body.className = "map-marker-body";
          if (item.image) { const image = document.createElement("img"); image.src = item.image; image.alt = ""; image.loading = "lazy"; image.decoding = "async"; body.append(image); }
          else { const name = document.createElement("span"); name.textContent = "ЖК"; body.append(name); }
          const tip = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          tip.setAttribute("class", "map-marker-tip"); tip.setAttribute("viewBox", "0 0 16 9"); tip.setAttribute("preserveAspectRatio", "none"); tip.setAttribute("aria-hidden", "true"); tip.setAttribute("focusable", "false");
          const tipPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
          tipPath.setAttribute("d", "M0 0h16l-8 9Z"); tipPath.setAttribute("fill", "currentColor"); tip.append(tipPath);
          marker.append(body, tip);
          if (neighborhood) { const name = document.createElement("span"); name.className = "map-marker-label"; name.textContent = item.name; marker.append(name); }
          marker.addEventListener("click", () => selectRef.current(item.id));
          // Both marker sizes end at the SVG tail tip, the geographic anchor.
          const instance = new maplibre.Marker({ element: marker, anchor: "bottom" }).setLngLat(point).addTo(map);
          markerRefs.current.push({ id: item.id, marker: instance, body, animation: animateMotion(body, [
            { transform: "scale(.72, .8)" },
            { transform: "scale(1.04, .98)", offset: .7 },
            { transform: "scale(1)" },
          ], { duration: 420, easing: "cubic-bezier(.22,.75,.2,1)" }) });
        }
        if (!bounds.isEmpty() && !(catalogue && camera.current)) map.fitBounds(bounds, { padding: 80, maxZoom: 14, duration: 0 });
        for (const layer of ["project-area", "project-border-confirmed", "project-border-candidate"]) {
          map.on("mouseenter", layer, () => { if (map) map.getCanvas().style.cursor = "pointer"; });
          map.on("mouseleave", layer, () => { if (map) map.getCanvas().style.cursor = ""; });
          map.on("click", layer, event => { const projectId = event.features?.[0]?.properties?.projectId; if (typeof projectId === "string") selectRef.current(projectId); });
        }
        setReady(true);
      };
      map.once("load", addGeometry);
      map.on("error", () => { if (!disposed) setTilesFailed(true); });
      // A failed remote style never removes the locally persisted geometry.
      map.once("error", () => { if (!map || disposed || geometryLoaded) return; map.once("style.load", addGeometry); map.setStyle(emptyMapStyle); });
    })().catch(() => { if (!disposed) setUnavailable(true); });
    return () => {
      disposed = true;
      controller.abort();
      media.removeEventListener("change", stopMotion);
      if (catalogue && map) {
        const center = map.getCenter();
        camera.current = { center: [center.lng, center.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() };
      }
      markerRefs.current.forEach(item => { item.animation?.cancel(); item.marker.remove(); });
      markerRefs.current = [];
      placeMarkerRefs.current.forEach(item => item.marker.remove());
      placeMarkerRefs.current = [];
      map?.remove();
      mapRef.current = null;
      libraryRef.current = null;
    };
  }, [mapDataKey, lang, styleUrl, catalogue]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    for (const marker of markerRefs.current) {
      const active = marker.id === selectedId;
      const element = marker.marker.getElement();
      const wasActive = element.dataset.selected === "true";
      const from = active && !wasActive ? marker.body.getBoundingClientRect() : null;
      if (wasActive !== active) marker.animation?.cancel();
      element.dataset.selected = String(active);
      element.setAttribute("aria-pressed", String(active));
      if (wasActive !== active) {
        // Let MapLibre recalculate its bottom anchor after the existing size switch.
        marker.marker.setLngLat(marker.marker.getLngLat());
        if (from) {
          const to = marker.body.getBoundingClientRect();
          if (to.width && to.height) {
            marker.animation = animateMotion(marker.body, [
              { transform: `translate(${from.left + from.width / 2 - to.left - to.width / 2}px, ${from.bottom - to.bottom}px) scale(${from.width / to.width}, ${from.height / to.height})` },
              { transform: "scale(1.04, .98)", offset: .72 },
              { transform: "scale(1)" },
            ], { duration: 460, easing: "cubic-bezier(.22,.75,.2,1)" });
          }
        }
      }
    }
    if (map.getLayer("project-selected")) map.setFilter("project-selected", ["all", ["==", ["get", "projectId"], selectedId ?? ""], ["!=", ["geometry-type"], "Point"], ["==", ["get", "relation"], "confirmed"], ["!=", ["get", "kind"], "inferred_construction_zone"]]);
    if (map.getLayer("project-border-candidate")) map.setPaintProperty("project-border-candidate", "line-width", ["case", ["==", ["get", "projectId"], selectedId ?? ""], 3, 2]);
    if (!selected) { focusedProject.current = null; return; }
    // Updating source data must not refocus a project the reader already selected.
    if (catalogue && focusedProject.current === selected.id) return;
    focusedProject.current = selected.id;
    const animation = moveIn(panel.current, "right");
    const points: [number, number][] = [];
    for (const geometry of selected.geometries) coordinates(geometry.geojson.coordinates, point => points.push(point));
    if (selected.point) points.push(selected.point);
    if (!points.length) return () => animation?.cancel();
    let west = points[0]![0], east = west, south = points[0]![1], north = south;
    for (const [longitude, latitude] of points) { west = Math.min(west, longitude); east = Math.max(east, longitude); south = Math.min(south, latitude); north = Math.max(north, latitude); }
    map.fitBounds([[west, south], [east, north]], { padding: 90, maxZoom: 15, duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 650, essential: false });
    return () => animation?.cancel();
  }, [selectedId, selected, ready]);

  useEffect(() => {
    const map = mapRef.current;
    const maplibre = libraryRef.current;
    if (!map || !maplibre || !ready || !neighborhood) return;
    for (const item of placeMarkerRefs.current) {
      const element = item.marker.getElement();
      const visible = !neighborhoodCategory || item.category === neighborhoodCategory;
      element.hidden = !visible;
      element.dataset.selected = String(item.id === selectedPlaceId);
      element.setAttribute("aria-pressed", String(item.id === selectedPlaceId));
    }
    const places = neighborhood.groups.flatMap(group => group.places).filter(place => !neighborhoodCategory || place.category === neighborhoodCategory);
    const place = places.find(item => item.id === selectedPlaceId);
    const duration = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 550;
    if (place?.point) { map.easeTo({ center: place.point, zoom: Math.max(map.getZoom(), 15), duration, essential: false }); return; }
    const bounds = new maplibre.LngLatBounds();
    if (neighborhood.center) bounds.extend(neighborhood.center);
    for (const item of places) if (item.point) bounds.extend(item.point);
    if (!bounds.isEmpty() && places.some(item => item.point)) map.fitBounds(bounds, { padding: 60, maxZoom: 15, duration, essential: false });
  }, [ready, neighborhood, neighborhoodCategory, selectedPlaceId]);

  const geometryDetails = <details className="map-geometry-details"><summary>{lang === "kz" ? "Карта деректері" : "Данные карты"}</summary><ul className="map-legend">{Object.entries(geometryColors).map(([kind, color]) => <li key={kind}><span style={{ "--swatch": color } as CSSProperties} aria-hidden="true" />{label(kind, lang)}</li>)}</ul>{(selected ? [selected] : items).map(item => <div key={item.id}><strong>{item.name}</strong>{item.geometries.map(geometry => <p key={geometry.id}>{label(geometry.kind, lang)}<br />{label(geometry.accuracy, lang)} — {label(geometry.relation, lang)}<br />{geometry.method}<br />{t.source}: {geometry.sourceId}</p>)}</div>)}</details>;
  return <section className={catalogue ? "map-layout" : "project-map"} aria-label={t.map} onClickCapture={catalogue ? trackProjectEntry : undefined}>
    <div className="map-frame"><div ref={container} className="map-canvas" aria-label={t.map} />{unavailable ? <p className="map-status" role="status">{t.mapUnavailable}</p> : tilesFailed ? <p className="map-status" role="status">{lang === "kz" ? "Карта негізі жүктелмеді. Нысандар тізімде қолжетімді." : "Подложка недоступна. Объекты остаются в списке."}</p> : null}</div>
    {catalogue ? <aside ref={panel} className="map-panel" tabIndex={0} aria-label={lang === "kz" ? "Таңдалған нысан" : "Выбранный объект"}>
      <div className="map-panel-top"><button type="button" className="text-button" onClick={() => setSelectedId(null)}>← {lang === "kz" ? "Барлық ЖК" : "Все ЖК"}</button>{selected && <button type="button" className="text-button" aria-label={lang === "kz" ? "Карточканы жабу" : "Закрыть карточку"} onClick={() => setSelectedId(null)}><Icon name="close" size={17} /></button>}</div>
      {selected && <><Link href={projectHref(selected.id)} prefetch={true}><ProjectCover id={selected.id} name={selected.name} src={selected.image} /></Link><div className="map-project-heading"><h2><Link href={projectHref(selected.id)}>{selected.name}</Link></h2><Score value={selected.score ?? null} zone={selected.zone} unknownCount={selected.unknownCount} lang={lang} /></div><p>{selected.address}</p><div className="actions">{selected.companyId ? <Link href={href(`/companies/${encodeURIComponent(selected.companyId)}`, lang, { from: from ? `${returnLocation.pathname}${returnLocation.search}${returnLocation.hash}` : undefined })}>{selected.company} →</Link> : <span>{selected.company}</span>}<CompareToggle id={selected.id} name={selected.name} lang={lang} compact /></div></>}
      <div className="map-other"><h3>{selected ? (lang === "kz" ? "Басқа ЖК" : "Другие ЖК") : (lang === "kz" ? "Тұрғын үй кешендері" : "Жилые комплексы")}</h3>{items.filter(item => item.id !== selectedId).map(item => <button type="button" className="map-result" key={item.id} onClick={() => setSelectedId(item.id)}><ProjectCover id={item.id} name={item.name} src={item.image} transition={false} /><span><strong>{item.name}</strong><small>{item.address}</small>{item.score != null && <span>{item.score === 0 && (item.unknownCount ?? 0) >= 6 ? (lang === "kz" ? "Мәлімет жеткіліксіз" : "Недостаточно данных") : item.score}</span>}{!item.point && !item.geometries.length && <small>{t.noCoordinates}</small>}</span></button>)}{!items.length && <p className="muted">{t.noResults}</p>}</div>
      {!!noCoordinates.length && <p className="muted">{lang === "kz" ? "Координатсыз нысандар" : "Без координат"}: {noCoordinates.length}</p>}{geometryDetails}
    </aside> : <>{geometryDetails}<div className="map-legend">{items.map(item => <Link key={item.id} href={projectHref(item.id)}>{item.name}</Link>)}</div></>}
  </section>;
}
