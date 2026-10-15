import assert from "node:assert/strict";
import test from "node:test";
import { isAdminHost, isAdminMutation, isAdminPath, webOrigins } from "./host-policy";

const production = webOrigins({ APP_ORIGIN: "https://saqurylys.help", ADMIN_ORIGIN: "https://ozek.saqurylys.help" });
const local = webOrigins({ APP_ORIGIN: "http://127.0.0.1:3300", ADMIN_ORIGIN: "http://ozek.localhost:3300" });

test("only the configured admin Host grants staff access, never forwarded authority", () => {
  assert.equal(isAdminHost(new Headers({ host: "ozek.saqurylys.help" }), production), true);
  assert.equal(isAdminHost(new Headers({ host: "OZEK.SAQURYLYS.HELP" }), production), true);
  for (const host of ["saqurylys.help", "other.saqurylys.help", "ozek.saqurylys.help.evil.test", "ozek.saqurylys.help:8080"]) {
    assert.equal(isAdminHost(new Headers({ host, "x-forwarded-host": production.admin.host }), production), false);
  }
  assert.equal(isAdminHost(new Headers({ "x-forwarded-host": production.admin.host }), production), false);
  assert.equal(isAdminHost(new Headers({ host: "ozek.localhost:3300" }), local), true);
  assert.equal(isAdminHost(new Headers({ host: "ozek.localhost:3000" }), local), false);
});

test("login, admin and live source search paths are restricted including descendants", () => {
  for (const path of ["/login", "/admin", "/api/auth", "/api/admin", "/demo", "/api/demo"]) {
    assert.equal(isAdminPath(path), true);
    assert.equal(isAdminPath(`${path}/`), true);
    assert.equal(isAdminPath(`${path}/nested/action`), true);
    assert.equal(isAdminPath(`${path}-public`), false);
  }
  for (const path of ["/", "/projects/house", "/methodology", "/api/projects", "/materials/document", "/identity/saq-qurylys-mark.svg"]) {
    assert.equal(isAdminPath(path), false);
  }
});

test("genuine HTTPS admin mutations work behind an HTTP backend", () => {
  const request = new Request("http://127.0.0.1:18080/api/auth/login", { method: "POST", headers: {
    host: production.admin.host, origin: production.admin.origin, "sec-fetch-site": "same-origin",
    "x-forwarded-host": "untrusted.example", "x-forwarded-proto": "http",
  } });
  assert.equal(isAdminMutation(request.headers, production), true);
  assert.equal(isAdminMutation(new Headers({ host: local.admin.host, origin: local.admin.origin }), local), true);
});

test("public and foreign origins cannot mutate the admin host", () => {
  for (const origin of [production.public.origin, "https://foreign.example", "http://ozek.saqurylys.help", "null", ""]) {
    assert.equal(isAdminMutation(new Headers({ host: production.admin.host, origin }), production), false);
  }
  assert.equal(isAdminMutation(new Headers({ host: production.admin.host }), production), false);
  assert.equal(isAdminMutation(new Headers({ host: production.public.host, origin: production.admin.origin }), production), false);
  for (const fetchSite of ["same-site", "cross-site"]) {
    assert.equal(isAdminMutation(new Headers({ host: production.admin.host, origin: production.admin.origin, "sec-fetch-site": fetchSite }), production), false);
  }
});

test("origins must be explicit and use different cookie hostnames", () => {
  assert.throws(() => webOrigins({ APP_ORIGIN: production.public.origin }), /ADMIN_ORIGIN/);
  assert.throws(() => webOrigins({ ADMIN_ORIGIN: production.admin.origin }), /APP_ORIGIN/);
  assert.throws(() => webOrigins({ APP_ORIGIN: "http://localhost:3300", ADMIN_ORIGIN: "http://localhost:4400" }), /separate hostnames/);
  for (const admin of ["ftp://ozek.saqurylys.help", "https://user@ozek.saqurylys.help", "https://ozek.saqurylys.help/login", "https://ozek.saqurylys.help/?next=login"]) {
    assert.throws(() => webOrigins({ APP_ORIGIN: production.public.origin, ADMIN_ORIGIN: admin }), /HTTP\(S\) origin/);
  }
});
