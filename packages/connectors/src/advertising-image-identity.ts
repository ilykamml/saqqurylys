import { validatePublicUrl } from "./http.js";

// Only the native Meta file form observed in Ads Library is immutable by pathname.
const META_FILE = /^\/v\/t39\.35426-6\/\d+_\d+_\d+_[a-z]\.(?:jpg|png|webp)$/;
const META_AUTH = new Set(["oh", "oe", "_nc_ohc", "_nc_oc", "_nc_ht", "_nc_gid"]);
const META_VARIANT = new Set(["stp", "ccb", "_nc_cat", "_nc_map", "_nc_sid", "_nc_zt", "_nc_ss"]);

/** A content/version identity only: this never grants network access, AI use or public display. */
export function advertisementCreativeImageIdentity(sourceId: "meta-ads" | "google-ads", value: string): string {
  const url = validatePublicUrl(value);
  url.hash = "";
  if (sourceId === "meta-ads" && url.protocol === "https:" && !url.port &&
    /^scontent[.-][a-z0-9.-]+\.fbcdn\.net$/.test(url.hostname) && META_FILE.test(url.pathname)) {
    // Unknown/duplicate keys might change the resource; retain that URL without collapsing it.
    const seen = new Set<string>();
    for (const key of url.searchParams.keys()) {
      if ((!META_AUTH.has(key) && !META_VARIANT.has(key)) || seen.has(key)) return url.toString();
      seen.add(key);
    }
    // oh/oe and access hashes expire; _nc_gid identifies a request/session, _nc_ht a CDN shard.
    // stp transformations and all other known variant parameters remain part of the identity.
    for (const key of META_AUTH) url.searchParams.delete(key);
    url.searchParams.sort();
    return `meta-native-image:${url.pathname}${url.search}`;
  }
  // Google simgad URLs already contain their immutable native resource ID. Their query is not discarded.
  return url.toString();
}
