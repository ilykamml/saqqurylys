interface WebOrigins { public: URL; admin: URL; additionalAdmins?: readonly URL[] }

/** Browser origins are explicit; never derive redirect targets from proxy headers. */
export function webOrigins(env: Readonly<Record<string, string | undefined>> = process.env): WebOrigins {
  function origin(name: "APP_ORIGIN" | "ADMIN_ORIGIN"): URL {
    const value = env[name];
    if (!value) throw new Error(`${name} must be configured`);
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error(`${name} must be an HTTP(S) origin without a path`);
    return url;
  }
  const additionalAdmins = (env.ADMIN_ADDITIONAL_ORIGINS?.trim() ? env.ADMIN_ADDITIONAL_ORIGINS.split(",") : []).map(value => {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.hostname.includes("*")) throw new Error("ADMIN_ADDITIONAL_ORIGINS requires exact HTTPS origins without paths or wildcards");
    return url;
  });
  const origins = { public: origin("APP_ORIGIN"), admin: origin("ADMIN_ORIGIN"), additionalAdmins };
  if (origins.public.hostname === origins.admin.hostname) throw new Error("APP_ORIGIN and ADMIN_ORIGIN must use separate hostnames");
  if (origins.admin.protocol !== "https:" && origins.admin.hostname !== "localhost" && !origins.admin.hostname.endsWith(".localhost")) throw new Error("ADMIN_ORIGIN requires HTTPS or a localhost secure context");
  const hosts = new Set([origins.public.hostname, origins.admin.hostname]);
  for (const url of additionalAdmins) {
    if (hosts.has(url.hostname)) throw new Error("Admin origins must use separate hostnames");
    hosts.add(url.hostname);
  }
  return origins;
}

/** Nginx Proxy Manager must preserve Host. Forwarded hosts are not authority. */
export function isAdminHost(headers: Pick<Headers, "get">, origins = webOrigins()): boolean {
  const host = headers.get("host")?.toLowerCase();
  return host === origins.admin.host || (origins.additionalAdmins ?? []).some(origin => host === origin.host);
}

/** Resolve only an explicit browser origin; the backend URL and forwarded headers are not authority. */
export function requestWebOrigin(headers: Pick<Headers, "get">, origins = webOrigins()): URL | null {
  const host = headers.get("host")?.toLowerCase();
  if (host === origins.public.host) return origins.public;
  if (host === origins.admin.host) return origins.admin;
  return (origins.additionalAdmins ?? []).find(origin => host === origin.host) ?? null;
}

export function isWebMutation(headers: Pick<Headers, "get">, origins = webOrigins()): boolean {
  const fetchSite = headers.get("sec-fetch-site");
  const origin = requestWebOrigin(headers, origins);
  return origin !== null && headers.get("origin") === origin.origin && (!fetchSite || fetchSite === "same-origin" || fetchSite === "none");
}
