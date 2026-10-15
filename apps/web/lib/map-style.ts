import type { LayerSpecification, StyleSpecification } from "maplibre-gl";

export const DEFAULT_MAP_STYLE = "https://tiles.openfreemap.org/styles/liberty";
export const MAP_PALETTE = { ground: "#faf8f8", road: "#ae7d89", secondaryRoad: "#c29ba5", minorRoad: "#cfb3bb", roadCasing: "#fbf8f8", water: "#bad5dd", waterLabel: "#60828e", wood: "#b9c9ad", grass: "#d5dec7", field: "#dde2cd", building: "#d8cdd0", buildingOutline: "#bdb0b5", text: "#5d605a" };
export const emptyMapStyle: StyleSpecification = { version: 8, sources: {}, layers: [{ id: "background", type: "background", paint: { "background-color": MAP_PALETTE.ground } }] };

/** Keep the provider's real geometry, class filters, glyphs and attribution.
 * Minor streets exist at z12 around PARK LINE; service geometry starts at z13.
 * Reveal those existing layers earlier without manufacturing a street grid. */
export function documentaryMapStyle(style: StyleSpecification, lang: "ru" | "kz"): StyleSpecification {
  const layers: LayerSpecification[] = style.layers.filter(layer => layer.id !== "natural_earth").map(layer => {
    const sourceLayer = "source-layer" in layer ? layer["source-layer"] ?? "" : "";
    const id = layer.id.toLowerCase();
    const paint: Record<string, unknown> = { ...("paint" in layer ? layer.paint : {}) };
    if (layer.type === "background") paint["background-color"] = MAP_PALETTE.ground;
    if (layer.type === "fill") {
      if (sourceLayer === "water") paint["fill-color"] = MAP_PALETTE.water;
      else if (sourceLayer === "park" || /wood|forest/.test(id)) { paint["fill-color"] = MAP_PALETTE.wood; paint["fill-opacity"] = .7; paint["fill-outline-color"] = "#b3c3a7"; }
      else if (sourceLayer === "landcover") {
        paint["fill-color"] = ["match", ["get", "class"], "wood", MAP_PALETTE.wood, "grass", MAP_PALETTE.grass, "farmland", MAP_PALETTE.field, "sand", "#e9e3d6", "ice", "#e0e9e7", MAP_PALETTE.grass];
        paint["fill-opacity"] = .7;
        delete paint["fill-pattern"];
      } else if (sourceLayer === "landuse") {
        paint["fill-color"] = ["match", ["get", "class"], ["grass", "cemetery", "recreation_ground", "village_green", "allotments"], MAP_PALETTE.grass, ["farmland", "farmyard", "orchard", "vineyard"], MAP_PALETTE.field, "industrial", "#ece8e7", "#f4f0ef"];
      } else if (sourceLayer === "building") { paint["fill-color"] = MAP_PALETTE.building; paint["fill-outline-color"] = MAP_PALETTE.buildingOutline; }
      else if (sourceLayer === "transportation") { paint["fill-color"] = "#e7d6dc"; delete paint["fill-pattern"]; }
    }
    if (layer.type === "fill-extrusion" && sourceLayer === "building") { paint["fill-extrusion-color"] = MAP_PALETTE.building; paint["fill-extrusion-opacity"] = .75; }
    if (layer.type === "line") {
      if (sourceLayer === "waterway" || sourceLayer === "water") paint["line-color"] = MAP_PALETTE.water;
      else if (sourceLayer === "transportation") {
        const casing = /casing/.test(id);
        const minor = /(?:minor|street)/.test(id);
        const service = /service|track/.test(id);
        if (/rail/.test(id)) { paint["line-color"] = "#b8b0b2"; }
        else {
          paint["line-color"] = casing ? MAP_PALETTE.roadCasing : ["match", ["get", "class"], ["motorway", "trunk", "primary"], MAP_PALETTE.road, ["secondary", "tertiary"], MAP_PALETTE.secondaryRoad, MAP_PALETTE.minorRoad];
          paint["line-opacity"] = casing ? .85 : ["match", ["get", "class"], ["motorway", "trunk", "primary"], .82, ["secondary", "tertiary"], .75, ["minor", "street"], .78, .65];
          if (minor || service) {
            // Liberty otherwise keeps minor cores at zero width until z13.5,
            // and service cores until z15.5, despite available vector geometry.
            paint["line-width"] = service
              ? ["interpolate", ["linear"], ["zoom"], 12, 0, 13, casing ? 1.3 : .6, 14, casing ? 1.8 : 1, 16, casing ? 4 : 2.5, 20, casing ? 10 : 7]
              : ["interpolate", ["linear"], ["zoom"], 11, 0, 12, casing ? 1.4 : .75, 13, casing ? 1.8 : 1, 14, casing ? 3 : 1.8, 16, casing ? 6 : 4, 20, casing ? 16 : 13];
            layer = { ...layer, minzoom: Math.min(layer.minzoom ?? 24, service ? 13 : 12) };
          }
        }
      } else if (sourceLayer === "park") paint["line-color"] = "#b3c3a7";
      else if (sourceLayer === "boundary") paint["line-color"] = "#bba9af";
    }
    if (layer.type === "symbol" && layer.layout?.["text-field"]) {
      paint["text-color"] = /water/.test(sourceLayer) ? MAP_PALETTE.waterLabel : /road|highway/.test(id) ? "#855f69" : MAP_PALETTE.text;
      paint["text-halo-color"] = MAP_PALETTE.ground;
      // Numbered road shields and house numbers must keep their actual fields.
      if (!["transportation_name", "housenumber"].includes(sourceLayer) && !/shield|airport|aerodrome/.test(id)) return { ...layer, paint, layout: { ...layer.layout, "text-field": ["coalesce", ["get", lang === "kz" ? "name:kk" : "name:ru"], ["get", "name"], ["get", "name:latin"]] } } as LayerSpecification;
    }
    return { ...layer, paint } as LayerSpecification;
  });
  return { ...style, layers };
}
