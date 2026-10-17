import "server-only";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Actor, Role } from "@saq/domain";
import {
  AccessError, InternalStoreUnavailable, hashAccessToken, withInternalStore,
} from "../../../packages/db/src/internal-store";
import type { AccessInvitation, AccessSession, IssuedSession } from "../../../packages/db/src/internal-store";
import { isAdminHost, isAdminMutation, webOrigins } from "./host-policy";

export interface StaffIdentity extends Actor { email: string; name: string; csrf: string }

const privateHeaders = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow, noarchive" };

export function authCookiePolicy() {
  const secure = webOrigins().admin.protocol === "https:";
  return { session: secure ? "__Host-saq_session" : "saq_session", binding: secure ? "__Host-saq_challenge" : "saq_challenge", secure };
}

/** No Domain and no issuance expiry: the browser cookie is session-only; SQLite enforces the fixed TTL. */
export function setAuthCookie(response: Response, kind: "session" | "binding", token: string | null): void {
  const policy = authCookiePolicy();
  if (token !== null && !/^[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error("Invalid access cookie");
  response.headers.append("Set-Cookie", `${policy[kind]}=${token ?? ""}; Path=/; HttpOnly; SameSite=Lax${policy.secure ? "; Secure" : ""}${token === null ? "; Max-Age=0" : ""}`);
}

function requestCookie(request: Request, name: string): string | null {
  const matches = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  if (matches.length !== 1) return null;
  const value = matches[0]!.slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : null;
}

export function requestSessionHash(request: Request): string | null {
  if (!isAdminHost(request.headers)) return null;
  const token = requestCookie(request, authCookiePolicy().session);
  return token ? hashAccessToken(token) : null;
}

export function staffIdentity(session: AccessSession): StaffIdentity {
  return { id: session.id, email: session.email, name: session.name, role: session.role, csrf: session.csrf };
}

/** Request-only, with no next/headers dependency or positive identity cache. Safe for the proxy. */
export async function readRequestSession(request: Request): Promise<StaffIdentity | null> {
  try {
    const tokenHash = requestSessionHash(request);
    if (!tokenHash) return null;
    const session = withInternalStore(store => store.readSession(tokenHash));
    return session ? staffIdentity(session) : null;
  } catch { return null; }
}

export function authConfigured(): boolean {
  try { webOrigins(); return withInternalStore(() => true); }
  catch { return false; }
}

export async function currentStaff(): Promise<StaffIdentity | null> {
  const requestHeaders = await headers();
  return readRequestSession(new Request(webOrigins().admin, { headers: requestHeaders }));
}

export async function requireStaff(role?: Role): Promise<StaffIdentity> {
  if (!isAdminHost(await headers())) notFound();
  const identity = await currentStaff();
  if (!identity) redirect(new URL("/login", webOrigins().admin).href);
  if (role === "admin" && identity.role !== "admin") redirect(new URL("/admin?notice=forbidden", webOrigins().admin).href);
  return identity;
}

export function requestOrigin(request: Request): string {
  if (!isAdminHost(request.headers)) throw new AccessError("Требуется служебный адрес платформы", 403);
  return webOrigins().admin.origin;
}

export function assertSameOrigin(request: Request): void {
  if (!isAdminMutation(request.headers)) throw new AccessError("Запрос с другого адреса отклонён", 403);
}

export function assertCsrf(value: FormDataEntryValue | null, identity: StaffIdentity): void {
  if (typeof value !== "string") throw new AccessError("Недействительный токен запроса", 403);
  const supplied = Buffer.from(value);
  const expected = Buffer.from(identity.csrf);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new AccessError("Недействительный токен запроса", 403);
}

export function authJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: privateHeaders });
}

export function authFailure(error: unknown): Response {
  if (error instanceof AccessError) return authJson({ error: error.message }, error.status);
  return authJson({ error: new InternalStoreUnavailable().message }, 503);
}

/** Bound both declared and streamed bytes; do not trust Content-Length alone. */
export async function readAuthJson(request: Request, maxBytes = 32 * 1024): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") throw new AccessError("Ожидается JSON");
  if (Number(request.headers.get("content-length")) > maxBytes) throw new AccessError("Слишком большой запрос", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new AccessError("Пустой запрос");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new AccessError("Слишком большой запрос", 413); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("object required");
    return body as Record<string, unknown>;
  } catch { throw new AccessError("Некорректный JSON"); }
}

export function authString(body: Record<string, unknown>, key: string, maxLength = 200): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) throw new AccessError(`Некорректное поле: ${key}`);
  return value.trim();
}

export function requireRequestSession(request: Request, role?: "admin"): AccessSession {
  const tokenHash = requestSessionHash(request);
  if (!tokenHash) throw new AccessError("Требуется вход", 401);
  const session = withInternalStore(store => store.readSession(tokenHash));
  if (!session) throw new AccessError("Требуется вход", 401);
  if (role === "admin" && session.role !== "admin") throw new AccessError("Недостаточно прав", 403);
  return session;
}

export function assertManagementCsrf(body: Record<string, unknown>, session: AccessSession): void {
  assertCsrf(typeof body.csrf === "string" ? body.csrf : null, staffIdentity(session));
}

function browserBinding(request: Request, required: boolean): { token: string; hash: string } {
  const existing = requestCookie(request, authCookiePolicy().binding);
  if (!existing && required) throw new AccessError("Проверка не привязана к этому браузеру. Начните заново.");
  const token = existing ?? randomBytes(32).toString("base64url");
  return { token, hash: hashAccessToken(token) };
}

function successfulCeremony(issued: IssuedSession): Response {
  const { csrf: _csrf, ...identity } = staffIdentity(issued.session);
  const response = authJson({ ok: true, identity, expiresAt: new Date(issued.session.expiresAt).toISOString() });
  setAuthCookie(response, "session", issued.token);
  return response;
}

export async function authenticationOptions(request: Request): Promise<Response> {
  assertSameOrigin(request);
  await readAuthJson(request, 4096);
  const binding = browserBinding(request, false);
  const options = await generateAuthenticationOptions({ rpID: webOrigins().admin.hostname, userVerification: "required", timeout: 60_000 });
  const challenge = withInternalStore(store => store.createChallenge({ purpose: "authentication", challenge: options.challenge, browserHash: binding.hash, userId: null, invitationId: null, sessionHash: null }));
  const response = authJson({ challengeId: challenge.id, options });
  setAuthCookie(response, "binding", binding.token);
  return response;
}

export async function authenticationVerify(request: Request): Promise<Response> {
  assertSameOrigin(request);
  const body = await readAuthJson(request);
  const challengeId = authString(body, "challengeId");
  const binding = browserBinding(request, true);
  const response = body.response as AuthenticationResponseJSON | undefined;
  if (!response || typeof response !== "object" || typeof response.id !== "string" || response.id.length > 2048 || typeof response.response?.userHandle !== "string") throw new AccessError("Некорректный ответ ключа");
  const context = withInternalStore(store => {
    const challenge = store.getChallenge(challengeId, binding.hash, "authentication");
    const credential = store.getCredential(response.id);
    const user = credential ? store.getUser(credential.userId) : null;
    if (!credential || credential.revokedAt !== null || !user || user.disabledAt !== null || response.response.userHandle !== user.userHandle) throw new AccessError("Ключ недоступен", 401);
    return { challenge, credential };
  });
  let verified;
  try {
    verified = await verifyAuthenticationResponse({ response, expectedChallenge: context.challenge.challenge, expectedOrigin: webOrigins().admin.origin, expectedRPID: webOrigins().admin.hostname, credential: context.credential, requireUserVerification: true });
  } catch { throw new AccessError("Не удалось проверить ключ. Начните вход заново."); }
  if (!verified.verified || !verified.authenticationInfo.userVerified) throw new AccessError("Подтвердите вход на вашем устройстве");
  const info = verified.authenticationInfo;
  const issued = withInternalStore(store => store.completeAuthentication({ challengeId, browserHash: binding.hash, credentialId: context.credential.id, previousCounter: context.credential.counter, newCounter: info.newCounter, backedUp: info.credentialBackedUp, deviceType: info.credentialDeviceType, sessionHash: requestSessionHash(request) }));
  return successfulCeremony(issued);
}

export async function registrationOptions(request: Request): Promise<Response> {
  assertSameOrigin(request);
  const body = await readAuthJson(request, 4096);
  const binding = browserBinding(request, false);
  const context = withInternalStore(store => {
    if (body.token !== undefined) {
      const token = authString(body, "token", 100);
      if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) throw new AccessError("Приглашение недействительно");
      const invitation = store.invitationByToken(hashAccessToken(token));
      // Name/email/role are invitation authority, never caller-controlled identity fields.
      return { user: { id: invitation.userId, name: invitation.name, email: invitation.email, userHandle: invitation.userHandle }, invitationId: invitation.id, sessionHash: null, credentials: [] };
    }
    const tokenHash = requestSessionHash(request);
    const session = tokenHash ? store.readSession(tokenHash) : null;
    if (!session) throw new AccessError("Требуется вход", 401);
    assertManagementCsrf(body, session);
    return { user: store.getUser(session.id)!, invitationId: null, sessionHash: session.tokenHash, credentials: store.listCredentials(session.id) };
  });
  const options = await generateRegistrationOptions({ rpName: "saq qurylys", rpID: webOrigins().admin.hostname, userID: Buffer.from(context.user.userHandle, "base64url"), userName: context.user.email, userDisplayName: context.user.name, timeout: 60_000, attestationType: "none", authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" }, excludeCredentials: context.credentials.map(credential => ({ id: credential.id, transports: credential.transports })) });
  const challenge = withInternalStore(store => store.createChallenge({ purpose: "registration", challenge: options.challenge, browserHash: binding.hash, userId: context.user.id, invitationId: context.invitationId, sessionHash: context.sessionHash }));
  const response = authJson({ challengeId: challenge.id, options });
  setAuthCookie(response, "binding", binding.token);
  return response;
}

export async function registrationVerify(request: Request): Promise<Response> {
  assertSameOrigin(request);
  const body = await readAuthJson(request);
  const challengeId = authString(body, "challengeId");
  const binding = browserBinding(request, true);
  const challenge = withInternalStore(store => store.getChallenge(challengeId, binding.hash, "registration"));
  if (challenge.sessionHash && (requestSessionHash(request) !== challenge.sessionHash || requireRequestSession(request).id !== challenge.userId)) throw new AccessError("Требуется исходная сессия", 401);
  const response = body.response as RegistrationResponseJSON | undefined;
  if (!response || typeof response !== "object") throw new AccessError("Некорректный ответ ключа");
  const label = body.label === undefined ? "Ключ доступа" : authString(body, "label", 100);
  let verified;
  try {
    verified = await verifyRegistrationResponse({ response, expectedChallenge: challenge.challenge, expectedOrigin: webOrigins().admin.origin, expectedRPID: webOrigins().admin.hostname, requireUserVerification: true, requireUserPresence: true });
  } catch { throw new AccessError("Не удалось зарегистрировать ключ. Начните заново."); }
  if (!verified.verified || !verified.registrationInfo.userVerified) throw new AccessError("Подтвердите регистрацию на вашем устройстве");
  const info = verified.registrationInfo;
  const issued = withInternalStore(store => store.completeRegistration({ challengeId, browserHash: binding.hash, credential: { id: info.credential.id, publicKey: info.credential.publicKey, counter: info.credential.counter, transports: info.credential.transports ?? [], deviceType: info.credentialDeviceType, backedUp: info.credentialBackedUp, label }, sessionHash: requestSessionHash(request) }));
  return successfulCeremony(issued);
}

export function invitationDto(invitation: AccessInvitation) {
  return { id: invitation.id, userId: invitation.userId, name: invitation.name, email: invitation.email, role: invitation.role, purpose: invitation.purpose, createdAt: new Date(invitation.createdAt).toISOString(), expiresAt: new Date(invitation.expiresAt).toISOString(), consumedAt: invitation.consumedAt === null ? null : new Date(invitation.consumedAt).toISOString(), revokedAt: invitation.revokedAt === null ? null : new Date(invitation.revokedAt).toISOString() };
}
