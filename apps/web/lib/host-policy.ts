interface WebOrigins { public: URL; admin: URL }

/** Browser origins are explicit; never derive redirect targets from proxy headers. */
export function webOrigins(env: Readonly<Record<string, string | undefined>> = process.env): WebOrigins {
  function origin(name: "APP_ORIGIN" | "ADMIN_ORIGIN"): URL {
    const value = env[name];
    if (!value) throw new Error(`${name} must be configured`);
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error(`${name} must be an HTTP(S) origin without a path`);
    return url;
  }
  const origins = { public: origin("APP_ORIGIN"), admin: origin("ADMIN_ORIGIN") };
  if (origins.public.hostname === origins.admin.hostname) throw new Error("APP_ORIGIN and ADMIN_ORIGIN must use separate hostnames");
  if (origins.admin.protocol !== "https:" && origins.admin.hostname !== "localhost" && !origins.admin.hostname.endsWith(".localhost")) throw new Error("ADMIN_ORIGIN requires HTTPS or a localhost secure context");
  return origins;
}

/** Nginx Proxy Manager must preserve Host. Forwarded hosts are not authority. */
export function isAdminHost(headers: Pick<Headers, "get">, origins = webOrigins()): boolean {
  return headers.get("host")?.toLowerCase() === origins.admin.host;
}

/** Resolve only an explicit browser origin; the backend URL and forwarded headers are not authority. */
export function requestWebOrigin(headers: Pick<Headers, "get">, origins = webOrigins()): URL | null {
  const host = headers.get("host")?.toLowerCase();
  if (host === origins.public.host) return origins.public;
  if (host === origins.admin.host) return origins.admin;
  return null;
}

export function isWebMutation(headers: Pick<Headers, "get">, origins = webOrigins()): boolean {
  const fetchSite = headers.get("sec-fetch-site");
  const origin = requestWebOrigin(headers, origins);
  return origin !== null && headers.get("origin") === origin.origin && (!fetchSite || fetchSite === "same-origin" || fetchSite === "none");
}
