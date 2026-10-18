import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { NextRequest } from "next/server";
import { hashAccessToken, withInternalStore } from "../../../packages/db/src/internal-store";

const origin = "https://ozek.example.test";
const hostname = "ozek.example.test";
const appOrigin = "https://entry.example.test";
const appHostname = "entry.example.test";
const appHeaders = { host: appHostname, origin: appOrigin };

interface TestKey { id: string; handle: string; privateKey: KeyObject; cose: Uint8Array<ArrayBuffer> }
interface RegistrationOptions { challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }
interface AuthenticationOptions { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }

function testKey(handle: string): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(new Map<number, number | Uint8Array<ArrayBuffer>>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
  return { id: randomBytes(32).toString("base64url"), handle, privateKey, cose };
}

/** Test authenticator data, not a verifier mock: production SimpleWebAuthn parses and verifies it. */
function registrationResponse(key: TestKey, challenge: string, responseOrigin = origin, flags = 0x5d, rpId = new URL(responseOrigin).hostname): RegistrationResponseJSON {
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin: responseOrigin, crossOrigin: false }));
  const credentialId = Buffer.from(key.id, "base64url");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(credentialId.length);
  const authData = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([flags]), Buffer.alloc(4), Buffer.alloc(16), length, credentialId, key.cose]);
  const attestation = isoCBOR.encode(new Map<string, string | Uint8Array<ArrayBuffer> | Map<string, never>>([["fmt", "none"], ["attStmt", new Map<string, never>()], ["authData", authData]]));
  return { id: key.id, rawId: key.id, type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: clientData.toString("base64url"), attestationObject: Buffer.from(attestation).toString("base64url"), transports: ["internal"] } };
}

function authenticationResponse(key: TestKey, challenge: string, responseOrigin = origin, flags = 0x1d, counter = 0, rpId = new URL(responseOrigin).hostname): AuthenticationResponseJSON {
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: responseOrigin, crossOrigin: false }));
  const count = Buffer.alloc(4);
  count.writeUInt32BE(counter);
  const authData = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([flags]), count]);
  const signature = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), key.privateKey);
  return { id: key.id, rawId: key.id, type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: clientData.toString("base64url"), authenticatorData: authData.toString("base64url"), signature: signature.toString("base64url"), userHandle: key.handle } };
}

function post(path: string, body: unknown, cookie = "", headers: Record<string, string> = {}): Request {
  return new Request(`http://127.0.0.1:18080${path}`, { method: "POST", headers: { host: hostname, origin, "sec-fetch-site": "same-origin", "content-type": "application/json", cookie, ...headers }, body: JSON.stringify(body) });
}

function get(path: string, cookie = "", headers: Record<string, string> = {}): Request {
  return new Request(`http://127.0.0.1:18080${path}`, { headers: { host: hostname, cookie, ...headers } });
}

function cookiePair(response: Response, name: "session" | "challenge"): string {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith(`__Host-saq_${name}=`));
  assert.ok(cookie, `Missing ${name} cookie`);
  return cookie.split(";", 1)[0]!;
}

async function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number | null; stdout: string; stderr: string }>();
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../scripts/auth.ts", import.meta.url)), ...args], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += String(chunk); });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  child.once("error", reject);
  child.once("close", code => resolve({ code, stdout, stderr }));
  return promise;
}

test("private auth executes real registration/login, atomic invitations, management and operator procedures", { timeout: 60_000 }, async t => {
  // This loading-boundary hook selects only Next's empty server marker. Auth, SQLite, WebAuthn and all route handlers remain real.
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    return nextResolve(specifier, specifier === "server-only" ? { ...context, conditions: [...context.conditions, "react-server"] } : context);
  } });
  // Dynamic imports are intentional: they must occur after the server-only module-loading boundary is registered.
  const [auth, proxyModule, registrationOptionsRoute, registrationVerifyRoute, authenticationOptionsRoute, authenticationVerifyRoute, sessionRoute, logoutRoute, passkeysRoute, revokePasskeyRoute, profileRoute, invitationsRoute, revokeInvitationRoute, usersRoute, revokeUserRoute, updateUserRoute, workActionRoute, adminActionRoute, researchRoute] = await Promise.all([
    import("./auth"), import("../proxy"), import("../app/api/auth/registration/options/route"), import("../app/api/auth/registration/verify/route"),
    import("../app/api/auth/authentication/options/route"), import("../app/api/auth/authentication/verify/route"), import("../app/api/auth/session/route"), import("../app/api/auth/logout/route"),
    import("../app/api/account/passkeys/route"), import("../app/api/account/passkeys/revoke/route"), import("../app/api/account/profile/route"),
    import("../app/api/admin/access/invitations/route"), import("../app/api/admin/access/invitations/revoke/route"), import("../app/api/admin/access/users/route"), import("../app/api/admin/access/users/revoke/route"), import("../app/api/admin/access/users/update/route"),
    import("../app/api/work/[action]/route"), import("../app/api/admin/[action]/route"), import("../app/api/research/route"),
  ]);
  const saved = { ...process.env };
  const directory = mkdtempSync(join(tmpdir(), "saq-auth-api-"));
  process.env.INTERNAL_DB_PATH = join(directory, "auth", "internal.sqlite");
  process.env.APP_ORIGIN = appOrigin;
  process.env.ADMIN_ORIGIN = origin;
  delete process.env.ADMIN_ADDITIONAL_ORIGINS;
  delete process.env.DATABASE_URL;
  delete process.env.REDIS_URL;
  t.after(() => { process.env = saved; hook.deregister(); rmSync(directory, { recursive: true, force: true }); });

  await t.test("missing store fails closed without creating a database", async () => {
    assert.equal(auth.authConfigured(), false);
    const response = await authenticationOptionsRoute.POST(post("/api/auth/authentication/options", {}));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(await auth.readRequestSession(get("/", `__Host-saq_session=${randomBytes(32).toString("base64url")}`)), null);
    assert.equal(existsSync(process.env.INTERNAL_DB_PATH!), false);
  });

  let invitationToken = "";
  await t.test("operator init and competing first-admin bootstrap write one 0600 secret file with no stdout token", async () => {
    const initialized = await runCli(["init"]);
    assert.equal(initialized.code, 0, initialized.stderr);
    const outputs = [join(directory, "first.txt"), join(directory, "second.txt")];
    const results = await Promise.all(outputs.map(output => runCli(["bootstrap", "--id", "owner-existing-actor", "--name", "Owner", "--email", "owner@example.test", "--output", output])));
    assert.equal(results.filter(result => result.code === 0).length, 1);
    const index = results.findIndex(result => result.code === 0);
    const output = outputs[index]!;
    assert.equal(statSync(output).mode & 0o777, 0o600);
    assert.equal(existsSync(outputs[1 - index]!), false);
    const url = new URL(readFileSync(output, "utf8").trim());
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/invite");
    assert.equal(url.search, "");
    invitationToken = new URLSearchParams(url.hash.slice(1)).get("token")!;
    assert.match(invitationToken, /^[A-Za-z0-9_-]{43}$/u);
    for (const result of results) assert.equal(`${result.stdout}${result.stderr}`.includes(invitationToken), false);
    assert.equal(withInternalStore(store => store.listUsers()).length, 0);
    assert.equal(auth.authConfigured(), true);
  });

  await t.test("ordinary catalogue redirects to its own private login, never ozek, including canonical localhost", async () => {
    for (const browserOrigin of [appOrigin, origin]) {
      const host = new URL(browserOrigin).host;
      const page = await proxyModule.proxy(new NextRequest("http://127.0.0.1:18080/?lang=ru&view=catalogue", { headers: { host, "x-forwarded-host": "untrusted.example" } }));
      assert.equal(page.status, 307);
      const location = new URL(page.headers.get("location")!);
      assert.equal(location.origin, browserOrigin);
      assert.equal(location.pathname, "/login");
      assert.equal(location.searchParams.get("next"), "/?lang=ru&view=catalogue");
      assert.equal(page.headers.get("cache-control"), "private, no-store");
      const login = await proxyModule.proxy(new NextRequest("http://127.0.0.1:18080/login", { headers: { host } }));
      assert.equal(login.headers.get("x-middleware-next"), "1");
      const data = await proxyModule.proxy(new NextRequest("http://127.0.0.1:18080/api/public/projects", { headers: { host, range: "bytes=0-100", rsc: "1" } }));
      assert.equal(data.status, 401);
    }
    const savedApp = process.env.APP_ORIGIN;
    const savedAdmin = process.env.ADMIN_ORIGIN;
    process.env.APP_ORIGIN = "http://localhost:3300";
    process.env.ADMIN_ORIGIN = "http://ozek.localhost:3300";
    try {
      const page = await proxyModule.proxy(new NextRequest("http://localhost:3300/?lang=ru&view=catalogue", { headers: { host: "localhost:3300" } }));
      assert.equal(page.status, 307);
      assert.equal(new URL(page.headers.get("location")!).origin, "http://localhost:3300");
      const alias = await proxyModule.proxy(new NextRequest("http://127.0.0.1:3300/", { headers: { host: "127.0.0.1:3300", "x-forwarded-host": "localhost:3300" } }));
      assert.equal(alias.status, 404);
    } finally { process.env.APP_ORIGIN = savedApp; process.env.ADMIN_ORIGIN = savedAdmin; }
  });

  let ownerKey: TestKey;
  let ownerBinding = "";
  let ownerCookie = "";
  let ownerCsrf = "";
  await t.test("real resident UV registration is browser/purpose-bound, and two invitation verifies have one winner", async () => {
    const firstResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token: invitationToken, name: "Untrusted", email: "untrusted@example.test", role: "analyst" }));
    assert.equal(firstResponse.status, 200);
    ownerBinding = cookiePair(firstResponse, "challenge");
    const first = await firstResponse.json() as RegistrationOptions;
    assert.equal(first.options.user.name, "owner@example.test");
    assert.equal(first.options.user.displayName, "Owner");
    assert.equal(first.options.rp.id, hostname);
    assert.equal(first.options.authenticatorSelection?.residentKey, "required");
    assert.equal(first.options.authenticatorSelection?.userVerification, "required");
    assert.equal(first.options.authenticatorSelection?.authenticatorAttachment, undefined);
    assert.equal(first.options.attestation, "none");
    assert.equal(withInternalStore(store => store.invitationByToken(hashAccessToken(invitationToken))).consumedAt, null);
    const key1 = testKey(first.options.user.id);
    const noBinding = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: first.challengeId, response: registrationResponse(key1, first.options.challenge) }));
    assert.equal(noBinding.status, 400);
    for (const response of [registrationResponse(key1, first.options.challenge, "https://foreign.example.test"), registrationResponse(key1, first.options.challenge, origin, 0x59)]) {
      const invalid = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: first.challengeId, response }, ownerBinding));
      assert.equal(invalid.status, 400);
      assert.equal(invalid.headers.getSetCookie().length, 0);
    }
    const secondResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token: invitationToken }, ownerBinding));
    const second = await secondResponse.json() as RegistrationOptions;
    const key2 = testKey(second.options.user.id);
    const verifies = await Promise.all([
      registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: first.challengeId, response: registrationResponse(key1, first.options.challenge), label: "Owner passkey" }, ownerBinding)),
      registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: second.challengeId, response: registrationResponse(key2, second.options.challenge), label: "Owner passkey" }, ownerBinding)),
    ]);
    assert.equal(verifies.filter(response => response.status === 200).length, 1);
    const winnerIndex = verifies.findIndex(response => response.status === 200);
    ownerKey = [key1, key2][winnerIndex]!;
    const winner = verifies[winnerIndex]!;
    ownerCookie = cookiePair(winner, "session");
    const cookie = winner.headers.getSetCookie().find(value => value.startsWith("__Host-saq_session="))!;
    assert.match(cookie, /; Path=\/; HttpOnly; SameSite=Lax; Secure$/u);
    assert.doesNotMatch(cookie, /Domain=|Max-Age=|Expires=/iu);
    const success = await winner.json();
    assert.deepEqual(success.identity, { id: "owner-existing-actor", name: "Owner", email: "owner@example.test", role: "admin" });
    assert.equal(success.ok, true);
    assert.equal(success.identity.csrf, undefined);
    const users = withInternalStore(store => store.listUsers());
    assert.equal(users.length, 1);
    assert.equal(users[0]!.credentialCount, 1);
    const replay = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: first.challengeId, response: registrationResponse(key1, first.options.challenge) }, ownerBinding));
    assert.notEqual(replay.status, 200);
    const session = await sessionRoute.GET(get("/api/auth/session", ownerCookie));
    assert.equal(session.status, 200);
    ownerCsrf = (await session.json()).identity.csrf;
    assert.ok(ownerCsrf);
    assert.equal((await auth.readRequestSession(get("/", ownerCookie)))?.id, "owner-existing-actor");
    assert.equal(await auth.readRequestSession(get("/", ownerCookie, { host: "untrusted.example.test", "x-forwarded-host": hostname })), null);
    assert.equal(await auth.readRequestSession(get("/", ownerCookie.replace("__Host-saq_session", "saq_staff"))), null);
    assert.equal(await auth.readRequestSession(get("/", `${ownerCookie}; ${ownerCookie}`)), null);
  });

  await t.test("discoverable login verifies real signatures, origin, UV, handle and binding without positive caching", async () => {
    const optionsResponse = await authenticationOptionsRoute.POST(post("/api/auth/authentication/options", {}, ownerBinding));
    const options = await optionsResponse.json() as AuthenticationOptions;
    assert.equal(options.options.userVerification, "required");
    assert.equal(options.options.allowCredentials?.length ?? 0, 0);
    const valid = authenticationResponse(ownerKey!, options.options.challenge);
    const wrongPurpose = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: options.challengeId, response: valid }, ownerBinding));
    assert.equal(wrongPurpose.status, 400);
    const noBinding = await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: options.challengeId, response: valid }));
    assert.equal(noBinding.status, 400);
    for (const response of [authenticationResponse(ownerKey!, options.options.challenge, "https://foreign.example.test"), authenticationResponse(ownerKey!, options.options.challenge, origin, 0x19), { ...valid, response: { ...valid.response, signature: randomBytes(70).toString("base64url") } }]) {
      assert.equal((await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: options.challengeId, response }, ownerBinding))).status, 400);
    }
    assert.equal((await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: options.challengeId, response: { ...valid, response: { ...valid.response, userHandle: "wrong-user" } } }, ownerBinding))).status, 401);
    const previousCookie = ownerCookie;
    const loggedIn = await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: options.challengeId, response: valid }, `${ownerBinding}; ${ownerCookie}`));
    assert.equal(loggedIn.status, 200);
    ownerCookie = cookiePair(loggedIn, "session");
    ownerCsrf = (await (await sessionRoute.GET(get("/api/auth/session", ownerCookie))).json()).identity.csrf;
    assert.equal(await auth.readRequestSession(get("/", previousCookie)), null);
    assert.equal((await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: options.challengeId, response: valid }, ownerBinding))).status, 400);
    assert.equal(withInternalStore(store => store.getCredential(ownerKey!.id))?.counter, 0); // Synced passkeys may legitimately keep zero counters.
  });

  await t.test("the same authenticated browser stays signed in after two days without a new ceremony", async context => {
    const before = await sessionRoute.GET(get("/api/auth/session", ownerCookie));
    assert.equal(before.status, 200);
    const identity = (await before.json()).identity;
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    context.mock.timers.tick(48 * 60 * 60 * 1000);
    const after = await sessionRoute.GET(get("/api/auth/session", ownerCookie));
    assert.equal(after.status, 200);
    assert.deepEqual((await after.json()).identity, identity);
    assert.equal((await auth.readRequestSession(get("/", ownerCookie)))?.id, identity.id);
  });

  let devCookie = "";
  let devBinding = "";
  let devCsrf = "";
  let devId = "";
  let devKey: TestKey;
  await t.test("admin APIs reject missing CSRF, foreign origins, oversized bodies and issue single-return token DTOs", async () => {
    const input = { name: "Developer", email: "dev@example.test", role: "analyst", csrf: ownerCsrf };
    assert.equal((await invitationsRoute.POST(post("/api/admin/access/invitations", { ...input, csrf: "wrong" }, ownerCookie))).status, 403);
    assert.equal((await invitationsRoute.POST(post("/api/admin/access/invitations", input, ownerCookie, { origin: "https://foreign.example.test" }))).status, 403);
    assert.equal((await invitationsRoute.POST(post("/api/admin/access/invitations", { ...input, extra: "x".repeat(5000) }, ownerCookie))).status, 413);
    const created = await invitationsRoute.POST(post("/api/admin/access/invitations", input, ownerCookie));
    assert.equal(created.status, 200);
    const dto = await created.json();
    const invitationURL = new URL(dto.invitationURL);
    const token = new URLSearchParams(invitationURL.hash.slice(1)).get("token")!;
    assert.equal(invitationURL.search, "");
    assert.equal(invitationURL.origin, appOrigin);
    devId = dto.invitation.userId;
    const list = await invitationsRoute.GET(get("/api/admin/access/invitations", ownerCookie));
    const text = await list.text();
    assert.equal(text.includes(token), false);
    assert.equal(text.includes("tokenHash"), false);
    assert.equal((await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }))).status, 403);
    const optionResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }, "", appHeaders));
    const options = await optionResponse.json() as RegistrationOptions;
    assert.equal(options.options.rp.id, appHostname);
    devBinding = cookiePair(optionResponse, "challenge");
    devKey = testKey(options.options.user.id);
    const wrongHost = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: options.challengeId, response: registrationResponse(devKey, options.options.challenge) }, devBinding));
    assert.equal(wrongHost.status, 400);
    const wrongRp = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: options.challengeId, response: registrationResponse(devKey, options.options.challenge, appOrigin, 0x5d, hostname) }, devBinding, appHeaders));
    assert.equal(wrongRp.status, 400);
    const registered = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: options.challengeId, response: registrationResponse(devKey, options.options.challenge, appOrigin) }, devBinding, appHeaders));
    assert.equal(registered.status, 200);
    devCookie = cookiePair(registered, "session");
    assert.doesNotMatch(registered.headers.getSetCookie().join(";"), /Domain=|Max-Age=|Expires=/iu);
    devCsrf = (await (await sessionRoute.GET(get("/api/auth/session", devCookie, appHeaders))).json()).identity.csrf;
    assert.equal((await usersRoute.GET(get("/api/admin/access/users", devCookie, appHeaders))).status, 403);
    assert.equal((await revokeUserRoute.POST(post("/api/admin/access/users/revoke", { userId: "owner-existing-actor", csrf: devCsrf }, devCookie, appHeaders))).status, 403);
    assert.equal(await auth.readRequestSession(get("/", devCookie)), null);
    assert.equal((await usersRoute.GET(get("/api/admin/access/users", devCookie))).status, 401);
    const userList = await usersRoute.GET(get("/api/admin/access/users", ownerCookie));
    assert.equal(userList.status, 200);
    assert.equal((await userList.json()).users.find((user: { id: string }) => user.id === devId).credentialCount, 1);
    const revoked = await revokeUserRoute.POST(post("/api/admin/access/users/revoke", { userId: "owner-existing-actor", csrf: ownerCsrf }, ownerCookie));
    assert.equal(revoked.status, 409);
    assert.equal((await updateUserRoute.POST(post("/api/admin/access/users/update", { userId: "owner-existing-actor", role: "analyst", csrf: ownerCsrf }, ownerCookie))).status, 409);
    const adminInviteResponse = await invitationsRoute.POST(post("/api/admin/access/invitations", { name: "Second Admin", email: "admin2@example.test", role: "admin", csrf: ownerCsrf }, ownerCookie));
    const adminInvite = await adminInviteResponse.json();
    const adminToken = new URLSearchParams(new URL(adminInvite.invitationURL).hash.slice(1)).get("token");
    assert.equal(new URL(adminInvite.invitationURL).origin, origin);
    const adminOptionsResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token: adminToken }));
    const adminOptions = await adminOptionsResponse.json() as RegistrationOptions;
    const adminKey = testKey(adminOptions.options.user.id);
    const adminRegistered = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: adminOptions.challengeId, response: registrationResponse(adminKey, adminOptions.options.challenge) }, cookiePair(adminOptionsResponse, "challenge")));
    assert.equal(adminRegistered.status, 200);
    const adminCookie = cookiePair(adminRegistered, "session");
    assert.equal((await usersRoute.GET(get("/api/admin/access/users", adminCookie))).status, 200);
    assert.equal((await updateUserRoute.POST(post("/api/admin/access/users/update", { userId: adminInvite.invitation.userId, role: "analyst", csrf: ownerCsrf }, ownerCookie))).status, 200);
    assert.equal((await sessionRoute.GET(get("/api/auth/session", adminCookie))).status, 401);
    assert.equal(withInternalStore(store => store.getUser(adminInvite.invitation.userId))?.role, "analyst");
  });

  await t.test("ordinary analyst login verifies its RP and serves private APIs without opening admin management", async () => {
    const optionsResponse = await authenticationOptionsRoute.POST(post("/api/auth/authentication/options", {}, devBinding, appHeaders));
    assert.equal(optionsResponse.status, 200);
    const options = await optionsResponse.json() as AuthenticationOptions;
    assert.equal(options.options.rpId, appHostname);
    const body = { challengeId: options.challengeId, response: authenticationResponse(devKey!, options.options.challenge, appOrigin) };
    const crossHost = await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { ...body, response: authenticationResponse(devKey!, options.options.challenge) }, devBinding));
    assert.equal(crossHost.status, 400);
    const oldAdminRp = await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { ...body, response: authenticationResponse(ownerKey!, options.options.challenge, appOrigin, 0x1d, 0, hostname) }, devBinding, appHeaders));
    assert.equal(oldAdminRp.status, 400);
    const loggedIn = await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", body, `${devBinding}; ${devCookie}`, appHeaders));
    assert.equal(loggedIn.status, 200);
    assert.equal(await auth.readRequestSession(get("/", devCookie, appHeaders)), null);
    devCookie = cookiePair(loggedIn, "session");
    devCsrf = (await (await sessionRoute.GET(get("/api/auth/session", devCookie, appHeaders))).json()).identity.csrf;
    assert.equal((await auth.readRequestSession(get("/", devCookie, appHeaders)))?.role, "analyst");
    for (const path of ["/?lang=ru&view=catalogue", "/api/public/projects", "/api/images/image", "/api/materials/material/file", "/account/passkeys", "/work/materials", "/work/signals", "/work/signals/signal/print", "/research", "/api/research", "/api/work/refresh"]) {
      const response = await proxyModule.proxy(new NextRequest(`http://127.0.0.1:18080${path}`, { headers: { ...appHeaders, cookie: devCookie, rsc: "1", range: "bytes=0-100" } }));
      assert.equal(response.headers.get("x-middleware-next"), "1", path);
    }
    for (const path of ["/admin", "/admin/access", "/api/admin/access/users", "/api/admin/research"]) {
      const response = await proxyModule.proxy(new NextRequest(`http://127.0.0.1:18080${path}`, { headers: { ...appHeaders, cookie: devCookie } }));
      assert.equal(response.status, 404, path);
    }
    const adminOptionsResponse = await authenticationOptionsRoute.POST(post("/api/auth/authentication/options", {}));
    const adminOptions = await adminOptionsResponse.json() as AuthenticationOptions;
    const denied = await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: adminOptions.challengeId, response: authenticationResponse(devKey!, adminOptions.options.challenge) }, cookiePair(adminOptionsResponse, "challenge")));
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.getSetCookie().length, 0);
  });

  await t.test("staff work preserves host sessions, login destinations, action boundaries, origin and CSRF without writing domain data", async () => {
    const staffPages = ["/work/materials?lang=kz&material=material-a", "/work/signals/signal-a?version=version-a", "/work/signals/signal-a/print?version=version-a", "/research?lang=kz&request=job-a"];
    const actions = ["material-add", "material-link", "refresh", "signal-review"];
    const adminActions = ["region", "region-create", "regions-enable-all", "source", "project-create", "project-part-add", "identity-resolve", "project-merge", "project-split", "geometry-import", "job-retry", "job-cancel"];
    const context = (action: string) => ({ params: Promise.resolve({ action }) });
    function formPost(path: string, cookie: string, headers: Record<string, string>, csrf?: string, returnTo = "/work/materials?material=material-a&subject=project-a") {
      const form = new FormData();
      if (csrf !== undefined) form.set("csrf", csrf);
      form.set("returnTo", returnTo);
      form.set("lang", "kz");
      // A missing required reason exercises authorization and redirect handling but never reaches a DB action.
      return new Request(`http://127.0.0.1:18080${path}`, { method: "POST", headers: { host: hostname, origin, "sec-fetch-site": "same-origin", cookie, ...headers }, body: form });
    }
    for (const identity of [{ cookie: devCookie, csrf: devCsrf, headers: appHeaders, origin: appOrigin }, { cookie: ownerCookie, csrf: ownerCsrf, headers: { host: hostname, origin }, origin }]) {
      for (const path of staffPages) {
        const anonymous = await proxyModule.proxy(new NextRequest(`http://127.0.0.1:18080${path}`, { headers: identity.headers }));
        assert.equal(anonymous.status, 307, path);
        const login = new URL(anonymous.headers.get("location")!);
        assert.equal(login.origin, identity.origin);
        assert.equal(login.pathname, "/login");
        assert.equal(login.searchParams.get("next"), path);
        const signedIn = await proxyModule.proxy(new NextRequest(`http://127.0.0.1:18080${path}`, { headers: { ...identity.headers, cookie: identity.cookie } }));
        assert.equal(signedIn.headers.get("x-middleware-next"), "1", path);
      }
      for (const action of actions) {
        const path = `/api/work/${action}`;
        assert.equal((await workActionRoute.POST(formPost(path, "", identity.headers), context(action))).status, 401);
        for (const csrf of [undefined, "wrong"]) assert.equal((await workActionRoute.POST(formPost(path, identity.cookie, identity.headers, csrf), context(action))).status, 403);
        assert.equal((await workActionRoute.POST(formPost(path, identity.cookie, { ...identity.headers, origin: "https://foreign.example.test" }, identity.csrf), context(action))).status, 403);
        const authorized = await workActionRoute.POST(formPost(path, identity.cookie, identity.headers, identity.csrf), context(action));
        assert.equal(authorized.status, 303);
        const destination = new URL(authorized.headers.get("location")!);
        assert.equal(destination.origin, identity.origin);
        assert.equal(destination.pathname, "/work/materials");
        assert.equal(destination.searchParams.get("material"), "material-a");
        assert.equal(destination.searchParams.get("subject"), "project-a");
        assert.equal(destination.searchParams.get("lang"), "kz");
        assert.equal(destination.searchParams.get("notice"), "error");
        assert.equal((await adminActionRoute.POST(formPost(`/api/admin/${action}`, identity.cookie, identity.headers, identity.csrf), context(action))).status, 404);
      }
      for (const action of adminActions) assert.equal((await workActionRoute.POST(formPost(`/api/work/${action}`, identity.cookie, identity.headers, identity.csrf), context(action))).status, 404);
      assert.equal((await researchRoute.POST(post("/api/research", {}, "", identity.headers))).status, 401);
      for (const csrf of [undefined, "wrong"]) assert.equal((await researchRoute.POST(post("/api/research", { csrf }, identity.cookie, identity.headers))).status, 403);
      assert.equal((await researchRoute.POST(post("/api/research", { csrf: identity.csrf }, identity.cookie, { ...identity.headers, origin: "https://foreign.example.test" }))).status, 403);
    }
    for (const action of adminActions) {
      const path = `/api/admin/${action}`;
      assert.equal((await adminActionRoute.POST(formPost(path, devCookie, appHeaders, devCsrf), context(action))).status, 404);
      assert.equal((await adminActionRoute.POST(formPost(path, devCookie, { host: hostname, origin }, devCsrf), context(action))).status, 401);
      assert.equal((await adminActionRoute.POST(formPost(path, ownerCookie, { host: hostname, origin }, "wrong"), context(action))).status, 403);
      assert.equal((await adminActionRoute.POST(formPost(path, ownerCookie, { host: hostname, origin: "https://foreign.example.test" }, ownerCsrf), context(action))).status, 403);
      const authorized = await adminActionRoute.POST(formPost(path, ownerCookie, { host: hostname, origin }, ownerCsrf, "/admin/jobs"), context(action));
      assert.equal(authorized.status, 303);
      assert.equal(new URL(authorized.headers.get("location")!).pathname, "/admin/jobs");
    }
    const adminRefresh = await workActionRoute.POST(formPost("/api/work/refresh", ownerCookie, { host: hostname, origin }, ownerCsrf, "/admin/jobs?job=job-a"), context("refresh"));
    assert.equal(new URL(adminRefresh.headers.get("location")!).pathname, "/admin/jobs");
    assert.equal(new URL(adminRefresh.headers.get("location")!).searchParams.get("job"), "job-a");
    const analystReturn = await workActionRoute.POST(formPost("/api/work/refresh", devCookie, appHeaders, devCsrf, "/admin/jobs"), context("refresh"));
    assert.equal(new URL(analystReturn.headers.get("location")!).pathname, "/work/materials");
  });

  await t.test("an admin may use the ordinary app with an actual app RP passkey but management still requires its host", async () => {
    const created = await invitationsRoute.POST(post("/api/admin/access/invitations", { name: "App Admin", email: "app-admin@example.test", role: "admin", csrf: ownerCsrf }, ownerCookie));
    assert.equal(created.status, 200);
    const issued = await created.json();
    const invitationURL = new URL(issued.invitationURL);
    assert.equal(invitationURL.origin, origin);
    const token = new URLSearchParams(invitationURL.hash.slice(1)).get("token");
    const optionsResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }, "", appHeaders));
    assert.equal(optionsResponse.status, 200);
    const options = await optionsResponse.json() as RegistrationOptions;
    assert.equal(options.options.rp.id, appHostname);
    const key = testKey(options.options.user.id);
    const binding = cookiePair(optionsResponse, "challenge");
    const registered = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: options.challengeId, response: registrationResponse(key, options.options.challenge, appOrigin) }, binding, appHeaders));
    assert.equal(registered.status, 200);
    const appCookie = cookiePair(registered, "session");
    assert.equal((await auth.readRequestSession(get("/", appCookie, appHeaders)))?.role, "admin");
    assert.equal((await usersRoute.GET(get("/api/admin/access/users", appCookie, appHeaders))).status, 403);
    const adminOptionsResponse = await authenticationOptionsRoute.POST(post("/api/auth/authentication/options", {}));
    const adminOptions = await adminOptionsResponse.json() as AuthenticationOptions;
    const wrongRp = await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: adminOptions.challengeId, response: authenticationResponse(key, adminOptions.options.challenge, origin, 0x1d, 0, appHostname) }, cookiePair(adminOptionsResponse, "challenge")));
    assert.equal(wrongRp.status, 400);
    const session = await (await sessionRoute.GET(get("/api/auth/session", appCookie, appHeaders))).json();
    assert.equal((await logoutRoute.POST(post("/api/auth/logout", { csrf: "wrong" }, appCookie, appHeaders))).status, 403);
    const form = new Request("http://127.0.0.1:18080/api/auth/logout", { method: "POST", headers: { ...appHeaders, cookie: appCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: session.identity.csrf }) });
    const loggedOut = await logoutRoute.POST(form);
    assert.equal(loggedOut.status, 303);
    assert.equal(loggedOut.headers.get("location"), `${appOrigin}/login`);
    assert.equal(loggedOut.headers.getSetCookie().filter(cookie => cookie.includes("Max-Age=0")).length, 2);
    assert.equal((await sessionRoute.GET(get("/api/auth/session", appCookie, appHeaders))).status, 401);
    assert.equal((await auth.readRequestSession(get("/", ownerCookie)))?.role, "admin");
  });

  await t.test("operator additional-key enrollment uses an approved HTTPS RP and preserves the existing administrator", async () => {
    const phoneOrigin = "https://phone.tail.example";
    const phoneHeaders = { host: "phone.tail.example", origin: phoneOrigin };
    process.env.ADMIN_ADDITIONAL_ORIGINS = phoneOrigin;
    try {
      const output = join(directory, "additional-admin-key.txt");
      const denied = await runCli(["add-key", "--id", "owner-existing-actor", "--origin", "https://unapproved.example", "--output", output]);
      assert.notEqual(denied.code, 0);
      assert.equal(existsSync(output), false);
      const originalUser = withInternalStore(store => store.getUser("owner-existing-actor"));
      const originalKeys = withInternalStore(store => store.listCredentials("owner-existing-actor"));
      const issued = await runCli(["add-key", "--id", "owner-existing-actor", "--origin", phoneOrigin, "--output", output]);
      assert.equal(issued.code, 0, issued.stderr);
      const url = new URL(readFileSync(output, "utf8").trim());
      assert.equal(url.origin, phoneOrigin);
      const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
      assert.equal(`${issued.stdout}${issued.stderr}`.includes(token), false);
      assert.equal(statSync(output).mode & 0o777, 0o600);
      assert.equal((await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }))).status, 403);
      const optionsResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }, "", phoneHeaders));
      assert.equal(optionsResponse.status, 200);
      const options = await optionsResponse.json() as RegistrationOptions;
      assert.equal(options.options.rp.id, phoneHeaders.host);
      assert.equal(options.options.user.id, ownerKey!.handle);
      const key = testKey(options.options.user.id);
      const binding = cookiePair(optionsResponse, "challenge");
      const body = { challengeId: options.challengeId, response: registrationResponse(key, options.options.challenge, phoneOrigin), label: "Phone Bitwarden", role: "analyst", userId: devId };
      const invalid = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { ...body, response: registrationResponse(key, options.options.challenge, phoneOrigin, 0x5d, hostname) }, binding, phoneHeaders));
      assert.equal(invalid.status, 400);
      assert.equal(withInternalStore(store => store.invitationByToken(hashAccessToken(token))).consumedAt, null);
      const competingOptionsResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }, binding, phoneHeaders));
      const competingOptions = await competingOptionsResponse.json() as RegistrationOptions;
      const competingBody = { ...body, challengeId: competingOptions.challengeId, response: registrationResponse(key, competingOptions.options.challenge, phoneOrigin) };
      const competing = await Promise.all([
        registrationVerifyRoute.POST(post("/api/auth/registration/verify", body, binding, phoneHeaders)),
        registrationVerifyRoute.POST(post("/api/auth/registration/verify", competingBody, binding, phoneHeaders)),
      ]);
      assert.deepEqual(competing.map(response => response.status).sort(), [200, 400]);
      const registered = competing.find(response => response.status === 200)!;
      assert.equal(withInternalStore(store => store.listCredentials("owner-existing-actor")).length, originalKeys.length + 1);
      const phoneCookie = cookiePair(registered, "session");
      assert.match(registered.headers.getSetCookie().join(";"), /Secure/);
      assert.deepEqual(withInternalStore(store => store.getUser("owner-existing-actor")), originalUser);
      for (const credential of originalKeys) assert.equal(withInternalStore(store => store.getCredential(credential.id))?.revokedAt, null);
      assert.equal((await auth.readRequestSession(get("/", ownerCookie)))?.id, "owner-existing-actor");
      assert.equal((await auth.readRequestSession(get("/", phoneCookie, phoneHeaders)))?.role, "admin");
      assert.equal(await auth.readRequestSession(get("/", phoneCookie)), null);
      assert.equal((await usersRoute.GET(get("/api/admin/access/users", phoneCookie, phoneHeaders))).status, 200);
      assert.equal((await registrationVerifyRoute.POST(post("/api/auth/registration/verify", body, binding, phoneHeaders))).status, 400);
      assert.equal((await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }, binding, phoneHeaders))).status, 400);
      const analystOptionsResponse = await authenticationOptionsRoute.POST(post("/api/auth/authentication/options", {}, "", phoneHeaders));
      const analystOptions = await analystOptionsResponse.json() as AuthenticationOptions;
      assert.equal((await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: analystOptions.challengeId, response: authenticationResponse(devKey!, analystOptions.options.challenge, phoneOrigin) }, cookiePair(analystOptionsResponse, "challenge"), phoneHeaders))).status, 403);
      const loginOptionsResponse = await authenticationOptionsRoute.POST(post("/api/auth/authentication/options", {}, binding, phoneHeaders));
      const loginOptions = await loginOptionsResponse.json() as AuthenticationOptions;
      assert.equal((await authenticationVerifyRoute.POST(post("/api/auth/authentication/verify", { challengeId: loginOptions.challengeId, response: authenticationResponse(key, loginOptions.options.challenge, phoneOrigin) }, binding, phoneHeaders))).status, 200);
    } finally { delete process.env.ADMIN_ADDITIONAL_ORIGINS; }
  });

  await t.test("profile and own passkey APIs work; adding a key needs its original session and revocation invalidates only that identity", async () => {
    assert.equal((await profileRoute.POST(post("/api/account/profile", { name: "Denied", email: "denied@example.test", csrf: "wrong" }, devCookie, appHeaders))).status, 403);
    assert.equal((await profileRoute.POST(post("/api/account/profile", { name: "Denied", email: "denied@example.test", csrf: devCsrf }, devCookie, { ...appHeaders, origin }))).status, 403);
    const profile = await profileRoute.POST(post("/api/account/profile", { name: "Developer Updated", email: "updated-dev@example.test", csrf: devCsrf, userId: "owner-existing-actor", role: "admin" }, devCookie, appHeaders));
    assert.equal(profile.status, 200);
    const identity = await auth.readRequestSession(get("/", devCookie, appHeaders));
    assert.equal(identity?.name, "Developer Updated");
    assert.equal(identity?.role, "analyst");
    assert.equal(identity?.id, devId);
    const listed = await passkeysRoute.GET(get("/api/account/passkeys", devCookie, appHeaders));
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).credentials[0].id, devKey!.id);
    const optionsResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { csrf: devCsrf }, `${devBinding}; ${devCookie}`, appHeaders));
    assert.equal(optionsResponse.status, 200);
    const options = await optionsResponse.json() as RegistrationOptions;
    const key = testKey(options.options.user.id);
    const body = { challengeId: options.challengeId, response: registrationResponse(key, options.options.challenge, appOrigin), label: "Second developer key", userId: "owner-existing-actor" };
    assert.equal((await registrationVerifyRoute.POST(post("/api/auth/registration/verify", body, devBinding, appHeaders))).status, 401);
    const registered = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", body, `${devBinding}; ${devCookie}`, appHeaders));
    assert.equal(registered.status, 200);
    assert.equal(await auth.readRequestSession(get("/", devCookie, appHeaders)), null);
    devCookie = cookiePair(registered, "session");
    devCsrf = (await (await sessionRoute.GET(get("/api/auth/session", devCookie, appHeaders))).json()).identity.csrf;
    assert.equal((await revokePasskeyRoute.POST(post("/api/account/passkeys/revoke", { credentialId: ownerKey!.id, csrf: devCsrf }, devCookie, appHeaders))).status, 404);
    assert.equal((await revokePasskeyRoute.POST(post("/api/account/passkeys/revoke", { credentialId: ownerKey!.id, csrf: ownerCsrf }, ownerCookie))).status, 409);
    assert.equal((await revokePasskeyRoute.POST(post("/api/account/passkeys/revoke", { credentialId: key.id, csrf: devCsrf }, devCookie, appHeaders))).status, 200);
    assert.equal((await sessionRoute.GET(get("/api/auth/session", devCookie, appHeaders))).status, 401);
    assert.equal((await auth.readRequestSession(get("/", ownerCookie)))?.role, "admin");
    assert.equal((await revokeUserRoute.POST(post("/api/admin/access/users/revoke", { userId: devId, csrf: ownerCsrf }, ownerCookie))).status, 200);
    assert.notEqual(withInternalStore(store => store.getUser(devId))?.disabledAt, null);
  });

  await t.test("revoked invitations cannot start registration and logout handles genuine forms and JSON", async () => {
    const created = await invitationsRoute.POST(post("/api/admin/access/invitations", { name: "Revoked", email: "revoked@example.test", role: "analyst", csrf: ownerCsrf }, ownerCookie));
    const issued = await created.json();
    assert.equal((await revokeInvitationRoute.POST(post("/api/admin/access/invitations/revoke", { invitationId: issued.invitation.id, csrf: ownerCsrf }, ownerCookie))).status, 200);
    const token = new URLSearchParams(new URL(issued.invitationURL).hash.slice(1)).get("token");
    assert.equal((await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }, "", appHeaders))).status, 400);
    const badLogout = await logoutRoute.POST(post("/api/auth/logout", { csrf: "wrong" }, ownerCookie));
    assert.equal(badLogout.status, 403);
    const form = new Request(`http://127.0.0.1:18080/api/auth/logout`, { method: "POST", headers: { host: hostname, origin, cookie: ownerCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: ownerCsrf }) });
    const loggedOut = await logoutRoute.POST(form);
    assert.equal(loggedOut.status, 303);
    assert.equal(loggedOut.headers.get("location"), `${origin}/login`);
    assert.equal(loggedOut.headers.getSetCookie().filter(cookie => cookie.includes("Max-Age=0")).length, 2);
    assert.equal(await auth.readRequestSession(get("/", ownerCookie)), null);
    assert.equal((await sessionRoute.GET(get("/api/auth/session", ownerCookie))).status, 401);
    const jsonLogout = await logoutRoute.POST(post("/api/auth/logout", {}));
    assert.equal(jsonLogout.status, 200);
    assert.deepEqual(await jsonLogout.json(), { ok: true });
    const secure = process.env.ADMIN_ORIGIN;
    const entry = process.env.APP_ORIGIN;
    process.env.ADMIN_ORIGIN = origin;
    process.env.APP_ORIGIN = "http://localhost:3300";
    try {
      const response = auth.authJson({ ok: true });
      auth.setAuthCookie(post("/", {}, "", { host: "localhost:3300", origin: "http://localhost:3300" }), response, "session", randomBytes(32).toString("base64url"));
      assert.match(response.headers.getSetCookie()[0]!, /^saq_session=/u);
      assert.doesNotMatch(response.headers.getSetCookie()[0]!, /; Secure|Domain=|Max-Age=|Expires=/iu);
      const adminResponse = auth.authJson({ ok: true });
      auth.setAuthCookie(post("/", {}), adminResponse, "session", randomBytes(32).toString("base64url"));
      assert.match(adminResponse.headers.getSetCookie()[0]!, /^__Host-saq_session=.*; Secure$/u);
      assert.doesNotMatch(adminResponse.headers.getSetCookie()[0]!, /Domain=|Max-Age=|Expires=/iu);
    } finally { process.env.ADMIN_ORIGIN = secure; process.env.APP_ORIGIN = entry; }
  });

  await t.test("operator invite defaults to an ordinary analyst and re-enrol requires a fresh real passkey for the same Actor.id", async () => {
    const developerOutput = join(directory, "operator-developer.txt");
    const developerResult = await runCli(["invite", "--id", "operator-developer", "--name", "CLI Developer", "--email", "cli-dev@example.test", "--output", developerOutput]);
    assert.equal(developerResult.code, 0, developerResult.stderr);
    const developerURL = new URL(readFileSync(developerOutput, "utf8").trim());
    assert.equal(developerURL.origin, appOrigin);
    const developerToken = new URLSearchParams(developerURL.hash.slice(1)).get("token")!;
    assert.equal(`${developerResult.stdout}${developerResult.stderr}`.includes(developerToken), false);
    assert.equal(statSync(developerOutput).mode & 0o777, 0o600);
    assert.equal(withInternalStore(store => store.invitationByToken(hashAccessToken(developerToken))).role, "analyst");
    const recoveryOutput = join(directory, "operator-recovery.txt");
    const result = await runCli(["re-enrol", "--id", "owner-existing-actor", "--output", recoveryOutput]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(withInternalStore(store => store.listCredentials("owner-existing-actor")).length, 0);
    assert.equal(withInternalStore(store => store.getCredential(ownerKey!.id))?.revokedAt === null, false);
    const recoveryURL = new URL(readFileSync(recoveryOutput, "utf8").trim());
    assert.equal(recoveryURL.origin, origin);
    const token = new URLSearchParams(recoveryURL.hash.slice(1)).get("token")!;
    assert.equal(`${result.stdout}${result.stderr}`.includes(token), false);
    assert.equal(statSync(recoveryOutput).mode & 0o777, 0o600);
    const optionsResponse = await registrationOptionsRoute.POST(post("/api/auth/registration/options", { token }));
    const options = await optionsResponse.json() as RegistrationOptions;
    assert.equal(options.options.user.id, ownerKey!.handle);
    const recoveredKey = testKey(options.options.user.id);
    const registered = await registrationVerifyRoute.POST(post("/api/auth/registration/verify", { challengeId: options.challengeId, response: registrationResponse(recoveredKey, options.options.challenge) }, cookiePair(optionsResponse, "challenge")));
    assert.equal(registered.status, 200);
    assert.equal((await registered.clone().json()).identity.id, "owner-existing-actor");
    assert.equal((await registered.json()).identity.role, "admin");
    const cookie = cookiePair(registered, "session");
    assert.equal((await auth.readRequestSession(get("/", cookie)))?.id, "owner-existing-actor");
    const session = await (await sessionRoute.GET(get("/api/auth/session", cookie))).json();
    assert.equal((await logoutRoute.POST(post("/api/auth/logout", { csrf: session.identity.csrf }, cookie))).status, 200);
    assert.equal((await sessionRoute.GET(get("/api/auth/session", cookie))).status, 401);
  });
});
