import { validatePublicUrl } from "./http.js";
import type { FetchedDocument } from "./types.js";

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Select one native creative from retained bytes; sibling search hits are not this material. */
export function readMetaAdMaterial(document: FetchedDocument, nativeId: string): Record<string, unknown> {
  const url = validatePublicUrl(document.url, ["www.facebook.com"]);
  if (url.pathname !== "/ads/library/" || url.searchParams.get("country") !== "KZ" || !/^\d{3,30}$/u.test(nativeId)) throw new Error("Invalid native Meta material");
  const raw = Buffer.from(document.body).toString("utf8").replace(/^for \(;;\);/, "");
  const root = object(object(JSON.parse(raw)).data);
  const library = object(root.ad_library_main ?? root.adLibraryMain);
  const connection = object(library.search_results_connection ?? library.searchResultsConnection ?? root);
  if (!Array.isArray(connection.edges)) throw new Error("Meta response has no native search connection");
  const rows = connection.edges.flatMap(edge => {
    const node = object(object(edge).node ?? edge);
    return Array.isArray(node.collated_results) ? node.collated_results.map(object) : [];
  });
  const matches = rows.filter(row => String(row.ad_archive_id) === nativeId);
  if (matches.length !== 1) throw new Error("Meta native ID is missing or ambiguous in captured bytes");
  return matches[0]!;
}
