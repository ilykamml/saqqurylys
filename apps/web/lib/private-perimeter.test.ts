import assert from "node:assert/strict";
import test from "node:test";
import { perimeterPolicy, safeAccessDestination } from "./private-perimeter";

const origins = { public: new URL("https://saqurylys.help"), admin: new URL("https://ozek.saqurylys.help") };
const pages = ["/", "/compare", "/projects/house", "/companies/company", "/materials/material", "/reports/report", "/laws/law", "/methodology", "/demo", "/admin/jobs", "/admin/signals/signal/print", "/account/passkeys", "/admin/access"];
const resources = [
  "/api/public/projects", "/api/images/image", "/api/materials/material/file", "/api/materials/material/document-pages/1",
  "/api/materials/material/advertisement-images/image", "/api/projects/project/neighborhood", "/api/demo/search", "/api/admin/jobs",
  "/api/auth/session", "/api/auth/login", "/api/auth/logout", "/_next/image", "/_next/data/build/projects.json",
  "/demo-assets/photos/photo.webp", "/demo-assets/banners/banner.jpg", "/map-assets/maplibre-gl.mjs", "/document.pdf",
  "/_next/static/chunks/private.js.map", "/_next/static/media/photo.webp", "/fonts/PT-Serif-OFL.txt", "/sitemap.xml",
];

function request(method: string, host: string, headers: Record<string, string> = {}) {
  return { method, headers: new Headers({ host, ...headers }) };
}

test("every app page and data/media surface requires a session regardless of RSC, prefetch or Range", () => {
  const variants: Record<string, string>[] = [{}, { rsc: "1", "next-router-prefetch": "1", purpose: "prefetch", range: "bytes=0-100" }];
  for (const headers of variants) {
    for (const method of ["GET", "HEAD"]) {
      for (const path of pages) assert.equal(perimeterPolicy(request(method, origins.admin.host, headers), path, origins), "private-page", path);
      for (const path of resources) assert.equal(perimeterPolicy(request(method, origins.admin.host, headers), path, origins), "private-resource", path);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of [...pages, ...resources, "/login", "/invite", "/robots.txt", "/identity/favicon.ico"]) {
        assert.equal(perimeterPolicy(request(method, origins.admin.host, headers), path, origins), "private-resource", `${method} ${path}`);
      }
    }
  }
});

test("anonymous allowlist contains only exact auth ceremonies and login technical assets", () => {
  for (const path of ["/login", "/invite", "/robots.txt", "/identity/saq-qurylys-crest.svg", "/identity/saq-qurylys-mark.svg", "/identity/favicon.ico", "/fonts/fonts.css", "/fonts/font-02.woff2", "/_next/static/chunks/app/login/page-123.js", "/_next/static/chunks/%5Broot-of-the-server%5D__123.js", "/_next/static/css/123.css", "/_next/static/media/font.woff2"]) {
    for (const method of ["GET", "HEAD"]) assert.equal(perimeterPolicy(request(method, origins.admin.host), path, origins), "public", path);
  }
  for (const path of ["/api/auth/authentication/options", "/api/auth/authentication/verify", "/api/auth/registration/options", "/api/auth/registration/verify"]) {
    assert.equal(perimeterPolicy(request("POST", origins.admin.host), path, origins), "public");
    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) assert.equal(perimeterPolicy(request(method, origins.admin.host), path, origins), "private-resource");
    assert.equal(perimeterPolicy(request("POST", origins.admin.host), `${path}/extra`, origins), "private-resource");
  }
  for (const path of ["/login/extra", "/invite/extra", "/identity/private.svg", "/fonts/font-99.woff2", "/_next/static/chunks/%2e%2e/private.js", "/_next/static/chunks/../private.js", "/_next/static/chunks%2fprivate.js", "/_next/static/chunks/private.json"]) {
    assert.equal(perimeterPolicy(request("GET", origins.admin.host), path, origins), "private-resource", path);
  }
});

test("entry host redirects only page reads and serves neither data nor technical assets", () => {
  for (const method of ["GET", "HEAD"]) {
    for (const path of [...pages, "/login", "/invite"]) assert.equal(perimeterPolicy(request(method, origins.public.host), path, origins), "entry-redirect", path);
    for (const path of [...resources, "/identity/saq-qurylys-crest.svg", "/fonts/fonts.css", "/_next/static/chunks/login.js"]) {
      assert.equal(perimeterPolicy(request(method, origins.public.host), path, origins), "not-found", path);
    }
    assert.equal(perimeterPolicy(request(method, origins.public.host), "/robots.txt", origins), "public");
  }
  for (const method of ["POST", "PUT", "DELETE"]) {
    for (const path of [...pages, "/api/auth/authentication/options", "/robots.txt"]) assert.equal(perimeterPolicy(request(method, origins.public.host), path, origins), "not-found");
  }
});

test("unknown or missing Host cannot become trusted through forwarded authority", () => {
  for (const host of ["", "evil.example", `${origins.admin.host}.evil.example`, `${origins.admin.host}:8080`]) {
    for (const path of [...pages, ...resources, "/login", "/invite", "/robots.txt", "/fonts/fonts.css"]) {
      assert.equal(perimeterPolicy(request("GET", host, { "x-forwarded-host": origins.admin.host }), path, origins), "not-found");
    }
  }
  assert.equal(perimeterPolicy(request("GET", origins.admin.host.toUpperCase()), "/login", origins), "public");
});

test("post-login destination stays on a real local page and excludes auth loops and private files", () => {
  assert.equal(safeAccessDestination("/projects/house?tab=history&from=%2F%3Fcity%3Doskemen#event"), "/projects/house?tab=history&from=%2F%3Fcity%3Doskemen#event");
  assert.equal(safeAccessDestination("/?city=oskemen&_rsc=secret"), "/?city=oskemen");
  for (const value of [undefined, "https://evil.example", "//evil.example", "/\\evil.example", "/login", "/invite#token=secret", "/api/public/projects", "/document.pdf", "/demo-assets/photo.jpg", "/%2f%2fevil.example", "/projects/%5cfoo", "/..//evil.example", "/admin\r\nLocation: https://evil.example"]) {
    assert.equal(safeAccessDestination(value), "/");
  }
});
