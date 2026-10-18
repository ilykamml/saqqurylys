import assert from "node:assert/strict";
import test from "node:test";
import { isAdminHost, isWebMutation, requestWebOrigin, webOrigins } from "./host-policy";

const production = webOrigins({ APP_ORIGIN: "https://saqurylys.help", ADMIN_ORIGIN: "https://ozek.saqurylys.help" });
const local = webOrigins({ APP_ORIGIN: "http://localhost:3300", ADMIN_ORIGIN: "http://ozek.localhost:3300" });

test("only the configured admin Host identifies management, never forwarded authority", () => {
  assert.equal(isAdminHost(new Headers({ host: "ozek.saqurylys.help" }), production), true);
  assert.equal(isAdminHost(new Headers({ host: "OZEK.SAQURYLYS.HELP" }), production), true);
  for (const host of ["saqurylys.help", "other.saqurylys.help", "ozek.saqurylys.help.evil.test", "ozek.saqurylys.help:8080"]) {
    assert.equal(isAdminHost(new Headers({ host, "x-forwarded-host": production.admin.host }), production), false);
  }
  assert.equal(isAdminHost(new Headers({ "x-forwarded-host": production.admin.host }), production), false);
  assert.equal(isAdminHost(new Headers({ host: "ozek.localhost:3300" }), local), true);
  assert.equal(isAdminHost(new Headers({ host: "ozek.localhost:3000" }), local), false);
});

test("both browser origins resolve only their exact configured Host, not aliases or proxy headers", () => {
  for (const origins of [production, local]) {
    for (const origin of [origins.public, origins.admin]) {
      assert.equal(requestWebOrigin(new Headers({ host: origin.host.toUpperCase(), "x-forwarded-host": "untrusted.example" }), origins)?.origin, origin.origin);
    }
    for (const host of ["untrusted.example", `${origins.public.host}.evil.test`, `${origins.admin.host}:8080`, "127.0.0.1:3300"]) {
      assert.equal(requestWebOrigin(new Headers({ host, "x-forwarded-host": origins.public.host }), origins), null);
    }
    assert.equal(requestWebOrigin(new Headers({ "x-forwarded-host": origins.admin.host }), origins), null);
  }
});

test("genuine same-origin mutations on either browser host work behind an HTTP backend", () => {
  for (const origins of [production, local]) {
    for (const origin of [origins.public, origins.admin]) {
      const request = new Request("http://127.0.0.1:18080/api/auth/authentication/options", { method: "POST", headers: {
        host: origin.host, origin: origin.origin, "sec-fetch-site": "same-origin",
        "x-forwarded-host": "untrusted.example", "x-forwarded-proto": "http",
      } });
      assert.equal(isWebMutation(request.headers, origins), true);
      assert.equal(isWebMutation(new Headers({ host: origin.host, origin: origin.origin }), origins), true);
    }
  }
});

test("cross-host and foreign origins cannot mutate either host even when same-site", () => {
  for (const origin of [production.public, production.admin]) {
    const other = origin === production.public ? production.admin : production.public;
    for (const supplied of [other.origin, "https://foreign.example", `http://${origin.host}`, "null", ""]) {
      assert.equal(isWebMutation(new Headers({ host: origin.host, origin: supplied }), production), false);
    }
    assert.equal(isWebMutation(new Headers({ host: origin.host }), production), false);
    for (const fetchSite of ["same-site", "cross-site"]) {
      assert.equal(isWebMutation(new Headers({ host: origin.host, origin: origin.origin, "sec-fetch-site": fetchSite }), production), false);
    }
  }
  assert.equal(isWebMutation(new Headers({ host: "evil.example", origin: production.public.origin, "x-forwarded-host": production.public.host }), production), false);
});

test("origins must be explicit and use different cookie hostnames", () => {
  assert.throws(() => webOrigins({ APP_ORIGIN: production.public.origin }), /ADMIN_ORIGIN/);
  assert.throws(() => webOrigins({ ADMIN_ORIGIN: production.admin.origin }), /APP_ORIGIN/);
  assert.throws(() => webOrigins({ APP_ORIGIN: "http://localhost:3300", ADMIN_ORIGIN: "http://localhost:4400" }), /separate hostnames/);
  for (const admin of ["ftp://ozek.saqurylys.help", "https://user@ozek.saqurylys.help", "https://ozek.saqurylys.help/login", "https://ozek.saqurylys.help/?next=login"]) {
    assert.throws(() => webOrigins({ APP_ORIGIN: production.public.origin, ADMIN_ORIGIN: admin }), /HTTP\(S\) origin/);
  }
  for (const admin of ["http://ozek.saqurylys.help", "http://192.168.1.5:3300", "http://localhost.evil.test:3300"]) {
    assert.throws(() => webOrigins({ APP_ORIGIN: production.public.origin, ADMIN_ORIGIN: admin }), /HTTPS or a localhost secure context/);
  }
});

test("extra admin origins are explicit HTTPS hosts with independent origin checks", () => {
  const phone = "https://home-pc.tail.example";
  const origins = webOrigins({ APP_ORIGIN: production.public.origin, ADMIN_ORIGIN: production.admin.origin, ADMIN_ADDITIONAL_ORIGINS: phone });
  assert.equal(origins.admin.origin, production.admin.origin);
  assert.equal(requestWebOrigin(new Headers({ host: "home-pc.tail.example" }), origins)?.origin, phone);
  assert.equal(isAdminHost(new Headers({ host: "home-pc.tail.example" }), origins), true);
  assert.equal(isWebMutation(new Headers({ host: "home-pc.tail.example", origin: phone }), origins), true);
  assert.equal(isWebMutation(new Headers({ host: "home-pc.tail.example", origin: production.admin.origin }), origins), false);
  assert.equal(requestWebOrigin(new Headers({ host: "100.82.145.40:3300", "x-forwarded-host": "home-pc.tail.example" }), origins), null);
  for (const value of ["http://home-pc.tail.example", "https://*.tail.example", `${phone}/login`, `${phone}?x=1`, "https://user:password@home-pc.tail.example", production.public.origin, production.admin.origin, `${phone},${phone}`]) {
    assert.throws(() => webOrigins({ APP_ORIGIN: production.public.origin, ADMIN_ORIGIN: production.admin.origin, ADMIN_ADDITIONAL_ORIGINS: value }));
  }
});
