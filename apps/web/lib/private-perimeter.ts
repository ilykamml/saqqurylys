import { requestWebOrigin } from "./host-policy";

type Origins = { public: URL; admin: URL; additionalAdmins?: readonly URL[] };
export type PerimeterPolicy = "not-found" | "public" | "private-page" | "private-resource";

// Add new browser pages here for private login redirects and safe post-login return URLs.
// Unlisted paths still require a real session; they never become anonymous resources.
const pages: Readonly<Record<string, true>> = {
  "/": true, "/login": true, "/invite": true, "/compare": true, "/methodology": true, "/demo": true,
  "/account/passkeys": true, "/research": true, "/work/materials": true, "/work/signals": true,
  "/admin": true, "/admin/access": true, "/admin/jobs": true,
  "/admin/audit": true, "/admin/objects": true, "/admin/regions": true, "/admin/sources": true,
};
const ceremonies: Readonly<Record<string, true>> = {
  "/api/auth/authentication/options": true, "/api/auth/authentication/verify": true,
  "/api/auth/registration/options": true, "/api/auth/registration/verify": true,
};
const identityAssets: Readonly<Record<string, true>> = {
  "/identity/favicon.ico": true, "/identity/saq-qurylys-crest.svg": true,
  "/identity/saq-qurylys-mark.svg": true, "/fonts/fonts.css": true,
};

export function isApplicationPage(pathname: string): boolean {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return pages[path] === true
    || /^\/(?:projects|companies|materials|reports|laws)\/[^/.\\%]+$/.test(path)
    || /^\/work\/signals\/[^/.\\%]+(?:\/print)?$/.test(path);
}

function isLoginAsset(pathname: string): boolean {
  if (identityAssets[pathname] === true || /^\/fonts\/font-(?:0[1-9]|1[0-9]|2[0-2])\.woff2$/.test(pathname)) return true;
  // Only executable/styles/font build assets, never source maps, optimized images or arbitrary public files.
  if (/%(?:2f|5c)/i.test(pathname)) return false;
  try { pathname = decodeURIComponent(pathname); } catch { return false; }
  if (/[\\%\u0000-\u0020\u007f]/.test(pathname) || pathname.includes("//") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(pathname)) return false;
  return /^\/_next\/static\/(?:chunks|css)\/.+\.(?:js|css)$/.test(pathname)
    || /^\/_next\/static\/media\/[^/]+\.woff2?$/.test(pathname);
}

export function perimeterPolicy(request: Pick<Request, "headers" | "method">, pathname: string, origins: Origins): PerimeterPolicy {
  const host = request.headers.get("host")?.toLowerCase();
  if (!requestWebOrigin(request.headers, origins)) return "not-found";
  const read = request.method === "GET" || request.method === "HEAD";
  if (read && pathname === "/robots.txt") return "public";
  if (host === origins.public.host && /^\/(?:admin(?:\/|$)|api\/admin(?:\/|$))/.test(pathname)) return "not-found";
  if (read && (pathname === "/login" || pathname === "/invite" || isLoginAsset(pathname))) return "public";
  if (request.method === "POST" && ceremonies[pathname] === true) return "public";
  return read && isApplicationPage(pathname) ? "private-page" : "private-resource";
}

/** Never send a successful ceremony to another origin, an API, a file or another authentication page. */
export function safeAccessDestination(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || /[\\\r\n]/.test(value)) return "/";
  try {
    const url = new URL(value, "https://private.invalid");
    if (url.origin !== "https://private.invalid" || !isApplicationPage(url.pathname) || /^\/(?:login|invite)\/?$/.test(url.pathname)) return "/";
    url.searchParams.delete("_rsc");
    return `${url.pathname}${url.search}${url.hash}`;
  } catch { return "/"; }
}
