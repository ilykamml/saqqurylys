import "server-only";
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getIronSession, type SessionOptions } from "iron-session";
import type { Actor, Role } from "@saq/domain";

const scrypt = promisify(scryptCallback);
interface StaffUser extends Actor { email: string; name: string; passwordHash: string }
export interface StaffSession { userId?: string; csrf?: string; expiresAt?: number }
export interface StaffIdentity extends Actor { email: string; name: string; csrf: string }

function configuredUsers(): StaffUser[] {
  const raw = process.env.STAFF_USERS_JSON;
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("STAFF_USERS_JSON must be an array");
  const ids = new Set<string>();
  const emails = new Set<string>();
  return parsed.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error("Invalid staff configuration");
    const user = entry as Record<string, unknown>;
    if (typeof user.id !== "string" || !user.id || typeof user.email !== "string" || typeof user.passwordHash !== "string" || !/^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/.test(user.passwordHash) || (user.role !== "admin" && user.role !== "analyst")) throw new Error("Invalid staff configuration");
    const email = user.email.trim().toLowerCase();
    if (ids.has(user.id) || emails.has(email)) throw new Error("Duplicate staff identity");
    ids.add(user.id); emails.add(email);
    return { id: user.id, email, name: typeof user.name === "string" ? user.name : email, role: user.role, passwordHash: user.passwordHash };
  });
}

export function authConfigured(): boolean {
  try { return (process.env.SESSION_PASSWORD?.length ?? 0) >= 32 && configuredUsers().length > 0; }
  catch { return false; }
}

export async function session() {
  const password = process.env.SESSION_PASSWORD;
  if (!password || password.length < 32) throw new Error("Staff access requires SESSION_PASSWORD of at least 32 characters");
  const options: SessionOptions = {
    password,
    cookieName: "saq_staff",
    ttl: 8 * 60 * 60,
    cookieOptions: { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 8 * 60 * 60 },
  };
  return getIronSession<StaffSession>(await cookies(), options);
}

export async function currentStaff(): Promise<StaffIdentity | null> {
  if (!authConfigured()) return null;
  const stored = await session();
  if (!stored.userId || !stored.csrf || !stored.expiresAt || stored.expiresAt <= Date.now()) return null;
  // Recheck membership and role on every request, rather than trusting an old cookie.
  const user = configuredUsers().find(item => item.id === stored.userId);
  return user ? { id: user.id, email: user.email, name: user.name, role: user.role, csrf: stored.csrf } : null;
}

export async function requireStaff(role?: Role): Promise<StaffIdentity> {
  const identity = await currentStaff();
  if (!identity) redirect("/login");
  if (role === "admin" && identity.role !== "admin") redirect("/admin?notice=forbidden");
  return identity;
}

export function requestOrigin(request: Request): string {
  if (process.env.APP_ORIGIN) return new URL(process.env.APP_ORIGIN).origin;
  const url = new URL(request.url);
  // Next may normalize request.url to localhost; Host preserves the browser authority.
  // Forwarded headers are deliberately not trusted. Proxies must set APP_ORIGIN.
  const host = request.headers.get("host");
  if (host) url.host = host;
  return url.origin;
}

export function assertSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const expected = requestOrigin(request);
  const fetchSite = request.headers.get("sec-fetch-site");
  if (!origin || origin !== expected || (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) throw new Error("Cross-origin operation rejected");
}

export function assertCsrf(value: FormDataEntryValue | null, identity: StaffIdentity): void {
  if (typeof value !== "string") throw new Error("Invalid request token");
  const supplied = Buffer.from(value);
  const expected = Buffer.from(identity.csrf);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error("Invalid request token");
}

export async function authenticate(email: string, password: string): Promise<StaffUser | null> {
  const user = configuredUsers().find(item => item.email === email.trim().toLowerCase());
  const [, salt, expectedHex] = (user?.passwordHash ?? `scrypt:${"00".repeat(16)}:${"00".repeat(64)}`).split(":");
  const actual = await scrypt(password, salt!, 64) as Buffer;
  const expected = Buffer.from(expectedHex!, "hex");
  return timingSafeEqual(actual, expected) && user ? user : null;
}

export async function establishSession(user: Actor): Promise<void> {
  const stored = await session();
  stored.userId = user.id;
  stored.csrf = randomBytes(32).toString("hex");
  stored.expiresAt = Date.now() + 8 * 60 * 60 * 1000;
  await stored.save();
}

// A bounded local throttle protects explicit offline deployments without requiring Redis.
const loginAttempts = new Map<string, { count: number; expires: number }>();
export function allowLogin(key: string): boolean {
  const now = Date.now();
  for (const [entry, state] of loginAttempts) if (state.expires <= now) loginAttempts.delete(entry);
  const state = loginAttempts.get(key);
  if (state && state.count >= 10) return false;
  if (loginAttempts.size >= 2000 && !state) return false;
  loginAttempts.set(key, { count: (state?.count ?? 0) + 1, expires: state?.expires ?? now + 15 * 60 * 1000 });
  return true;
}
