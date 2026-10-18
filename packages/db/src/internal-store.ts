import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getInternalDbPath } from '../../config/src/index.js';

export type AccessRole = 'admin' | 'analyst';
export type InvitationPurpose = 'bootstrap' | 'signup' | 're-enrolment' | 'additional-key';
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const INVITATION_TTL_MS = 24 * 60 * 60 * 1000;

export class AccessError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}
export class InternalStoreUnavailable extends Error {
  constructor() { super('Внутреннее хранилище доступа недоступно. Требуется операторская инициализация или восстановление.'); }
}
export interface AccessUser {
  id: string; email: string; name: string; role: AccessRole; userHandle: string;
  disabledAt: number | null; createdAt: number; updatedAt: number;
}
export interface AccessCredential {
  id: string; userId: string; rpId: string; publicKey: Uint8Array<ArrayBuffer>; counter: number; transports: string[];
  deviceType: 'singleDevice' | 'multiDevice'; backedUp: boolean; label: string;
  createdAt: number; lastUsedAt: number | null; revokedAt: number | null;
}
export interface AccessInvitation {
  id: string; tokenHash: string; userId: string; email: string; name: string; role: AccessRole;
  userHandle: string; purpose: InvitationPurpose; issuedBy: string | null; enrollmentOrigin: string | null;
  createdAt: number; expiresAt: number; consumedAt: number | null; revokedAt: number | null;
}
export interface AccessChallenge {
  id: string; purpose: 'authentication' | 'registration'; challenge: string; browserHash: string;
  userId: string | null; invitationId: string | null; sessionHash: string | null;
  createdAt: number; expiresAt: number; consumedAt: number | null;
}
export interface AccessSession {
  tokenHash: string; credentialId: string; id: string; email: string; name: string; role: AccessRole;
  csrf: string; origin: string; issuedAt: number;
}
export interface IssuedSession { token: string; session: AccessSession }
export interface VerifiedCredential {
  id: string; rpId: string; publicKey: Uint8Array<ArrayBuffer>; counter: number; transports: string[];
  deviceType: 'singleDevice' | 'multiDevice'; backedUp: boolean; label: string;
}
export interface AccessProfile { id: string; name: string; email: string; role: AccessRole }

export function hashAccessToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function validateAccessProfile(input: { id: string; name: string; email: string; role: string }): AccessProfile {
  const id = input.id.trim();
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  if (!id || id.length > 200 || /[\x00-\x20\x7f]/u.test(id)) throw new AccessError('Некорректный идентификатор пользователя');
  if (!name || name.length > 200 || /[\x00-\x1f\x7f]/u.test(name)) throw new AccessError('Укажите имя длиной до 200 символов');
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) throw new AccessError('Укажите корректный email');
  if (input.role !== 'admin' && input.role !== 'analyst') throw new AccessError('Некорректная роль');
  return { id, name, email, role: input.role };
}

function canonicalAccessOrigin(value: string): URL {
  let origin: URL;
  try { origin = new URL(value); }
  catch { throw new AccessError('Некорректный origin доступа'); }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== value) throw new AccessError('Требуется точный HTTP(S) origin доступа');
  return origin;
}

/** Existing and explicitly approved extra admin RPs; never infer authority from a request. */
function adminAccessOrigins(): URL[] {
  const primary = canonicalAccessOrigin(new URL(process.env.ADMIN_ORIGIN ?? '').origin);
  const additional = (process.env.ADMIN_ADDITIONAL_ORIGINS?.trim() ? process.env.ADMIN_ADDITIONAL_ORIGINS.split(',') : []).map(value => {
    const origin = new URL(value.trim());
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || origin.hostname.includes('*')) throw new AccessError('Дополнительный адрес администратора требует точный HTTPS origin');
    return origin;
  });
  return [primary, ...additional];
}

const userColumns = `id, email, name, role, user_handle AS userHandle, disabled_at AS disabledAt, created_at AS createdAt, updated_at AS updatedAt`;
const invitationColumns = `id, token_hash AS tokenHash, user_id AS userId, email, name, role, user_handle AS userHandle, purpose, issued_by AS issuedBy, enrollment_origin AS enrollmentOrigin, created_at AS createdAt, expires_at AS expiresAt, consumed_at AS consumedAt, revoked_at AS revokedAt`;
const challengeColumns = `id, purpose, challenge, browser_hash AS browserHash, user_id AS userId, invitation_id AS invitationId, session_hash AS sessionHash, created_at AS createdAt, expires_at AS expiresAt, consumed_at AS consumedAt`;
const credentialColumns = `id, user_id AS userId, rp_id AS rpId, public_key AS publicKey, counter, transports, device_type AS deviceType, backed_up AS backedUp, label, created_at AS createdAt, last_used_at AS lastUsedAt, revoked_at AS revokedAt`;

const schema = `
CREATE TABLE users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','analyst')), user_handle TEXT NOT NULL UNIQUE,
  disabled_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE credentials (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), rp_id TEXT NOT NULL, public_key BLOB NOT NULL,
  counter INTEGER NOT NULL CHECK(counter >= 0), transports TEXT NOT NULL,
  device_type TEXT NOT NULL CHECK(device_type IN ('singleDevice','multiDevice')),
  backed_up INTEGER NOT NULL CHECK(backed_up IN (0,1)), label TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
) STRICT;
CREATE INDEX credentials_user ON credentials(user_id);
CREATE TABLE invitations (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','analyst')),
  user_handle TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('bootstrap','signup','re-enrolment','additional-key')),
  enrollment_origin TEXT, issued_by TEXT REFERENCES users(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER, revoked_at INTEGER
) STRICT;
CREATE INDEX invitations_user ON invitations(user_id);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  credential_id TEXT NOT NULL REFERENCES credentials(id), csrf TEXT NOT NULL,
  origin TEXT NOT NULL, issued_at INTEGER NOT NULL, revoked_at INTEGER
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE challenges (
  id TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK(purpose IN ('authentication','registration')),
  challenge TEXT NOT NULL, browser_hash TEXT NOT NULL, user_id TEXT,
  invitation_id TEXT REFERENCES invitations(id), session_hash TEXT REFERENCES sessions(token_hash),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER,
  CHECK((purpose = 'authentication' AND invitation_id IS NULL AND session_hash IS NULL AND user_id IS NULL)
    OR (purpose = 'registration' AND user_id IS NOT NULL AND ((invitation_id IS NOT NULL AND session_hash IS NULL) OR (invitation_id IS NULL AND session_hash IS NOT NULL))))
) STRICT;
CREATE INDEX challenges_expiry ON challenges(expires_at);
CREATE TABLE access_audit (
  id INTEGER PRIMARY KEY, actor_id TEXT, action TEXT NOT NULL, target_id TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
PRAGMA user_version = 4;
`;

/** Explicit operator action only. Runtime constructors never create or migrate a store. */
export function initializeInternalStore(path = getInternalDbPath(), options: { legacyAdminOrigin?: string } = {}): void {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  if (!existsSync(path)) closeSync(openSync(path, 'wx', 0o600));
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new InternalStoreUnavailable();
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path, { timeout: 3000, enableForeignKeyConstraints: true });
  try {
    // Rebuilding invitations changes its CHECK constraint; dependent challenge references stay intact.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN IMMEDIATE');
    try {
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (version === 0) {
        const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get();
        if (table) throw new InternalStoreUnavailable();
        db.exec(schema);
      } else if (version === 1 || version === 2) {
        if (!options.legacyAdminOrigin) throw new AccessError('Для миграции явно укажите прежний доверенный ADMIN_ORIGIN');
        const legacyOrigin = canonicalAccessOrigin(options.legacyAdminOrigin);
        if (version === 1) {
          const now = Date.now();
          // Preserve live sessions, but never revive a cookie that had already expired.
          db.prepare('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL AND expires_at<=?').run(now, now);
          db.exec('ALTER TABLE sessions DROP COLUMN expires_at;');
        }
        // Before the host split every credential and session was issued on the configured admin origin.
        db.exec("ALTER TABLE credentials ADD COLUMN rp_id TEXT NOT NULL DEFAULT ''; ALTER TABLE sessions ADD COLUMN origin TEXT NOT NULL DEFAULT '';");
        db.prepare('UPDATE credentials SET rp_id=?').run(legacyOrigin.hostname);
        db.prepare('UPDATE sessions SET origin=?').run(legacyOrigin.origin);
        db.exec('PRAGMA user_version = 3;');
      } else if (version !== 3 && version !== 4) throw new InternalStoreUnavailable();
      if (version === 1 || version === 2 || version === 3) {
        db.exec(`CREATE TABLE invitations_next (
          id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
          email TEXT NOT NULL COLLATE NOCASE, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','analyst')),
          user_handle TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('bootstrap','signup','re-enrolment','additional-key')),
          enrollment_origin TEXT, issued_by TEXT REFERENCES users(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
          consumed_at INTEGER, revoked_at INTEGER
        ) STRICT;
        INSERT INTO invitations_next SELECT id,token_hash,user_id,email,name,role,user_handle,purpose,NULL,issued_by,created_at,expires_at,consumed_at,revoked_at FROM invitations;
        DROP TABLE invitations;
        ALTER TABLE invitations_next RENAME TO invitations;
        CREATE INDEX invitations_user ON invitations(user_id);
        PRAGMA user_version = 4;`);
      }
      if (db.prepare('PRAGMA foreign_key_check').get()) throw new InternalStoreUnavailable();
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

export class InternalAccessStore {
  private readonly db: DatabaseSync;
  constructor(path = getInternalDbPath()) {
    let db: DatabaseSync | undefined;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new InternalStoreUnavailable();
      db = new DatabaseSync(path, { timeout: 3000, enableForeignKeyConstraints: true });
      db.exec('PRAGMA synchronous = FULL;');
      if (db.prepare('PRAGMA user_version').get()?.user_version !== 4 || db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') throw new InternalStoreUnavailable();
      // Validate the complete auth schema without scanning data or running domain migrations.
      db.prepare(`SELECT ${userColumns} FROM users LIMIT 0`);
      db.prepare(`SELECT ${credentialColumns} FROM credentials LIMIT 0`);
      db.prepare(`SELECT ${invitationColumns} FROM invitations LIMIT 0`);
      db.prepare(`SELECT ${challengeColumns} FROM challenges LIMIT 0`);
      db.prepare('SELECT token_hash,user_id,credential_id,csrf,origin,issued_at,revoked_at FROM sessions LIMIT 0');
      db.prepare('SELECT id,actor_id,action,target_id,at FROM access_audit LIMIT 0');
      this.db = db;
    } catch { db?.close(); throw new InternalStoreUnavailable(); }
  }

  close(): void { this.db.close(); }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private audit(actorId: string | null, action: string, targetId: string, now: number): void {
    this.db.prepare('INSERT INTO access_audit(actor_id,action,target_id,at) VALUES (?,?,?,?)').run(actorId, action, targetId, now);
  }

  getUser(id: string): AccessUser | null {
    return this.db.prepare(`SELECT ${userColumns} FROM users WHERE id = ?`).get(id) as unknown as AccessUser | undefined ?? null;
  }

  getCredential(id: string): AccessCredential | null {
    const row = this.db.prepare(`SELECT ${credentialColumns} FROM credentials WHERE id = ?`).get(id);
    if (!row) return null;
    return { ...row, publicKey: row.publicKey, transports: JSON.parse(row.transports as string), backedUp: row.backedUp === 1 } as unknown as AccessCredential;
  }

  listCredentials(userId: string): AccessCredential[] {
    const rows = this.db.prepare(`SELECT ${credentialColumns} FROM credentials WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at,id`).all(userId);
    return rows.map(row => ({ ...row, transports: JSON.parse(row.transports as string), backedUp: row.backedUp === 1 }) as unknown as AccessCredential);
  }

  readSession(tokenHash: string): AccessSession | null {
    return this.db.prepare(`SELECT s.token_hash AS tokenHash, s.credential_id AS credentialId, u.id, u.email, u.name, u.role,
      s.csrf, s.origin, s.issued_at AS issuedAt
      FROM sessions s JOIN users u ON u.id=s.user_id JOIN credentials c ON c.id=s.credential_id AND c.user_id=u.id
      WHERE s.token_hash=? AND s.revoked_at IS NULL AND u.disabled_at IS NULL AND c.revoked_at IS NULL`).get(tokenHash) as unknown as AccessSession | undefined ?? null;
  }

  private requiredSession(tokenHash: string, admin = false): AccessSession {
    const session = this.readSession(tokenHash);
    if (!session) throw new AccessError('Требуется вход', 401);
    if (admin && session.role !== 'admin') throw new AccessError('Недостаточно прав', 403);
    return session;
  }

  private activeInvitation(id: string, now: number): AccessInvitation {
    const invitation = this.db.prepare(`SELECT ${invitationColumns} FROM invitations WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?`).get(id, now) as unknown as AccessInvitation | undefined;
    if (!invitation) throw new AccessError('Приглашение недействительно или истекло');
    if (invitation.purpose === 'additional-key') {
      const user = this.getUser(invitation.userId);
      if (!user || user.disabledAt !== null || user.role !== 'admin' || user.userHandle !== invitation.userHandle) throw new AccessError('Администратор недоступен', 403);
    }
    return invitation;
  }

  invitationByToken(tokenHash: string, now = Date.now()): AccessInvitation {
    const row = this.db.prepare('SELECT id FROM invitations WHERE token_hash=?').get(tokenHash);
    if (!row) throw new AccessError('Приглашение недействительно или истекло');
    return this.activeInvitation(row.id as string, now);
  }

  getChallenge(id: string, browserHash: string, purpose: AccessChallenge['purpose'], now = Date.now()): AccessChallenge {
    const row = this.db.prepare(`SELECT ${challengeColumns} FROM challenges WHERE id=? AND browser_hash=? AND purpose=? AND consumed_at IS NULL AND expires_at>?`).get(id, browserHash, purpose, now) as unknown as AccessChallenge | undefined;
    if (!row) throw new AccessError('Проверка недействительна или истекла. Начните заново.');
    return row;
  }

  createChallenge(input: Pick<AccessChallenge, 'purpose' | 'challenge' | 'browserHash' | 'userId' | 'invitationId' | 'sessionHash'>, now = Date.now()): AccessChallenge {
    return this.transaction(() => {
      if (input.invitationId) {
        const invitation = this.activeInvitation(input.invitationId, now);
        if (invitation.userId !== input.userId) throw new AccessError('Приглашение недействительно');
      }
      if (input.sessionHash && this.requiredSession(input.sessionHash).id !== input.userId) throw new AccessError('Требуется вход', 401);
      this.db.prepare('DELETE FROM challenges WHERE expires_at <= ?').run(now);
      const pending = this.db.prepare('SELECT COUNT(*) AS count FROM challenges WHERE browser_hash=? AND consumed_at IS NULL').get(input.browserHash)?.count as number;
      if (pending >= 20) throw new AccessError('Слишком много незавершённых проверок. Повторите через пять минут.', 429);
      const challenge: AccessChallenge = { ...input, id: randomUUID(), createdAt: now, expiresAt: now + CHALLENGE_TTL_MS, consumedAt: null };
      this.db.prepare('INSERT INTO challenges(id,purpose,challenge,browser_hash,user_id,invitation_id,session_hash,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(challenge.id, challenge.purpose, challenge.challenge, challenge.browserHash, challenge.userId, challenge.invitationId, challenge.sessionHash, now, challenge.expiresAt);
      return challenge;
    });
  }

  private consumeChallenge(challenge: AccessChallenge, now: number): void {
    const result = this.db.prepare('UPDATE challenges SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND expires_at>?').run(now, challenge.id, now);
    if (result.changes !== 1) throw new AccessError('Проверка уже использована', 409);
  }

  private issueSession(user: AccessUser, credentialId: string, origin: string, now: number, replacedHash?: string | null): IssuedSession {
    if (replacedHash) this.db.prepare('UPDATE sessions SET revoked_at=? WHERE token_hash=? AND origin=? AND revoked_at IS NULL').run(now, replacedHash, origin);
    const token = randomBytes(32).toString('base64url');
    const session: AccessSession = { tokenHash: hashAccessToken(token), credentialId, id: user.id, email: user.email, name: user.name, role: user.role, csrf: randomBytes(32).toString('base64url'), origin, issuedAt: now };
    this.db.prepare('INSERT INTO sessions(token_hash,user_id,credential_id,csrf,origin,issued_at) VALUES (?,?,?,?,?,?)').run(session.tokenHash, user.id, credentialId, session.csrf, origin, now);
    return { token, session };
  }

  completeRegistration(input: { challengeId: string; browserHash: string; origin: string; credential: VerifiedCredential; sessionHash?: string | null }, now = Date.now()): IssuedSession {
    return this.transaction(() => {
      const origin = canonicalAccessOrigin(input.origin);
      if (input.credential.rpId !== origin.hostname) throw new AccessError('RP ключа не соответствует origin');
      const challenge = this.getChallenge(input.challengeId, input.browserHash, 'registration', now);
      let user: AccessUser;
      let preserveSessions = false;
      if (challenge.invitationId) {
        const invitation = this.activeInvitation(challenge.invitationId, now);
        if (invitation.userId !== challenge.userId) throw new AccessError('Приглашение недействительно');
        if (invitation.purpose === 'additional-key') {
          if (invitation.enrollmentOrigin !== origin.origin || !adminAccessOrigins().some(approved => approved.origin === origin.origin)) throw new AccessError('Приглашение выдано для другого адреса', 403);
          user = this.getUser(invitation.userId)!;
          preserveSessions = true;
        } else if (invitation.purpose === 're-enrolment') {
          const existing = this.getUser(invitation.userId);
          if (!existing || existing.userHandle !== invitation.userHandle) throw new AccessError('Пользователь недоступен', 409);
          this.db.prepare('UPDATE users SET disabled_at=NULL,updated_at=? WHERE id=?').run(now, existing.id);
          user = { ...existing, disabledAt: null, updatedAt: now };
        } else {
          if (invitation.purpose === 'bootstrap' && this.db.prepare('SELECT id FROM users LIMIT 1').get()) throw new AccessError('Первый администратор уже создан', 409);
          if (this.db.prepare('SELECT id FROM users WHERE id=? OR email=?').get(invitation.userId, invitation.email)) throw new AccessError('Пользователь уже существует', 409);
          user = { id: invitation.userId, email: invitation.email, name: invitation.name, role: invitation.role, userHandle: invitation.userHandle, disabledAt: null, createdAt: now, updatedAt: now };
          this.db.prepare('INSERT INTO users(id,email,name,role,user_handle,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(user.id, user.email, user.name, user.role, user.userHandle, now, now);
        }
        const consumed = this.db.prepare('UPDATE invitations SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?').run(now, invitation.id, now);
        if (consumed.changes !== 1) throw new AccessError('Приглашение уже использовано', 409);
      } else {
        if (!challenge.sessionHash || challenge.sessionHash !== input.sessionHash) throw new AccessError('Требуется исходная сессия', 401);
        const actor = this.requiredSession(challenge.sessionHash);
        if (actor.id !== challenge.userId || actor.origin !== origin.origin) throw new AccessError('Недействительная сессия', 401);
        user = this.getUser(actor.id)!;
      }
      if (this.getCredential(input.credential.id)) throw new AccessError('Этот ключ уже зарегистрирован', 409);
      const credential = input.credential;
      this.db.prepare('INSERT INTO credentials(id,user_id,rp_id,public_key,counter,transports,device_type,backed_up,label,created_at,last_used_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(credential.id, user.id, credential.rpId, credential.publicKey, credential.counter, JSON.stringify(credential.transports), credential.deviceType, Number(credential.backedUp), credential.label, now, now);
      this.consumeChallenge(challenge, now);
      const issued = this.issueSession(user, credential.id, origin.origin, now, preserveSessions ? null : input.sessionHash);
      this.audit(user.id, challenge.invitationId ? 'invitation.accepted' : 'passkey.added', credential.id, now);
      return issued;
    });
  }

  completeAuthentication(input: { challengeId: string; browserHash: string; origin: string; credentialId: string; previousCounter: number; newCounter: number; backedUp: boolean; deviceType: AccessCredential['deviceType']; sessionHash?: string | null }, now = Date.now()): IssuedSession {
    return this.transaction(() => {
      const origin = canonicalAccessOrigin(input.origin);
      const challenge = this.getChallenge(input.challengeId, input.browserHash, 'authentication', now);
      const credential = this.getCredential(input.credentialId);
      const user = credential ? this.getUser(credential.userId) : null;
      if (!credential || credential.revokedAt !== null || credential.rpId !== origin.hostname || !user || user.disabledAt !== null) throw new AccessError('Ключ недоступен', 401);
      // Verification used this exact counter outside the transaction; a concurrent update must retry a new ceremony.
      if (credential.counter !== input.previousCounter) throw new AccessError('Ключ уже использован в другой проверке. Начните заново.', 409);
      this.db.prepare('UPDATE credentials SET counter=?,backed_up=?,device_type=?,last_used_at=? WHERE id=?').run(input.newCounter, Number(input.backedUp), input.deviceType, now, credential.id);
      this.consumeChallenge(challenge, now);
      const issued = this.issueSession(user, credential.id, origin.origin, now, input.sessionHash);
      this.audit(user.id, 'session.created', credential.id, now);
      return issued;
    });
  }

  revokeSession(tokenHash: string, now = Date.now()): void {
    this.transaction(() => {
      const session = this.readSession(tokenHash);
      this.db.prepare('UPDATE sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL').run(now, tokenHash);
      if (session) this.audit(session.id, 'session.revoked', session.credentialId, now);
    });
  }

  private createInvitation(profile: AccessProfile, purpose: InvitationPurpose, actorId: string | null, now: number, userHandle = randomBytes(32).toString('base64url'), enrollmentOrigin: string | null = null): { token: string; invitation: AccessInvitation } {
    if (purpose !== 're-enrolment' && purpose !== 'additional-key' && this.db.prepare('SELECT id FROM users WHERE id=? OR email=?').get(profile.id, profile.email)) throw new AccessError('Пользователь уже существует', 409);
    if (this.db.prepare('SELECT id FROM invitations WHERE (user_id=? OR email=?) AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?').get(profile.id, profile.email, now)) throw new AccessError('Действующее приглашение уже существует', 409);
    const token = randomBytes(32).toString('base64url');
    const invitation: AccessInvitation = { ...profile, id: randomUUID(), tokenHash: hashAccessToken(token), userId: profile.id, userHandle, purpose, issuedBy: actorId, enrollmentOrigin, createdAt: now, expiresAt: now + INVITATION_TTL_MS, consumedAt: null, revokedAt: null };
    this.db.prepare('INSERT INTO invitations(id,token_hash,user_id,email,name,role,user_handle,purpose,issued_by,enrollment_origin,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(invitation.id, invitation.tokenHash, invitation.userId, invitation.email, invitation.name, invitation.role, userHandle, purpose, actorId, enrollmentOrigin, now, invitation.expiresAt);
    this.audit(actorId, `invitation.${purpose}`, invitation.id, now);
    return { token, invitation };
  }

  createOperatorInvitation(input: { purpose: InvitationPurpose; id: string; name?: string; email?: string; role?: AccessRole; origin?: string }, now = Date.now()): { token: string; invitation: AccessInvitation } {
    return this.transaction(() => {
      if (input.purpose === 'additional-key') {
        const user = this.getUser(input.id);
        if (!user || user.disabledAt !== null || user.role !== 'admin') throw new AccessError('Требуется действующий администратор', 403);
        const origin = canonicalAccessOrigin(input.origin ?? '');
        if (!adminAccessOrigins().some(approved => approved.origin === origin.origin)) throw new AccessError('Адрес администратора не разрешён', 403);
        return this.createInvitation(validateAccessProfile(user), 'additional-key', null, now, user.userHandle, origin.origin);
      }
      if (input.purpose === 're-enrolment') {
        const user = this.getUser(input.id);
        if (!user) throw new AccessError('Пользователь не найден', 404);
        this.db.prepare('UPDATE invitations SET revoked_at=? WHERE user_id=? AND consumed_at IS NULL AND revoked_at IS NULL').run(now, user.id);
        this.db.prepare('UPDATE credentials SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now, user.id);
        this.db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now, user.id);
        this.audit(null, 'operator.re-enrolment', user.id, now);
        return this.createInvitation(validateAccessProfile(user), 're-enrolment', null, now, user.userHandle);
      }
      if (input.purpose === 'bootstrap') {
        if (this.db.prepare('SELECT id FROM users LIMIT 1').get() || this.db.prepare("SELECT id FROM invitations WHERE purpose='bootstrap' AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>?").get(now)) throw new AccessError('Первичная регистрация уже начата или завершена', 409);
      } else if (!this.db.prepare("SELECT id FROM users WHERE role='admin' AND disabled_at IS NULL LIMIT 1").get()) throw new AccessError('Сначала зарегистрируйте первого администратора', 409);
      const profile = validateAccessProfile({ id: input.id, name: input.name ?? '', email: input.email ?? '', role: input.purpose === 'bootstrap' ? 'admin' : input.role ?? 'analyst' });
      return this.createInvitation(profile, input.purpose, null, now);
    });
  }

  createAdminInvitation(sessionHash: string, input: { name: string; email: string; role: string }, now = Date.now()): { token: string; invitation: AccessInvitation } {
    return this.transaction(() => {
      const actor = this.requiredSession(sessionHash, true);
      const profile = validateAccessProfile({ ...input, id: randomUUID() });
      return this.createInvitation(profile, 'signup', actor.id, now);
    });
  }

  listInvitations(): AccessInvitation[] {
    return this.db.prepare(`SELECT ${invitationColumns} FROM invitations ORDER BY created_at DESC,id`).all() as unknown as AccessInvitation[];
  }

  revokeInvitation(id: string, sessionHash: string | null, now = Date.now()): void {
    this.transaction(() => {
      const actor = sessionHash ? this.requiredSession(sessionHash, true) : null;
      if (!this.db.prepare('SELECT id FROM invitations WHERE id=?').get(id)) throw new AccessError('Приглашение не найдено', 404);
      this.db.prepare('UPDATE invitations SET revoked_at=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL').run(now, id);
      this.audit(actor?.id ?? null, 'invitation.revoked', id, now);
    });
  }

  listUsers(): (AccessUser & { credentialCount: number })[] {
    return this.db.prepare(`SELECT u.id,u.email,u.name,u.role,u.user_handle AS userHandle,u.disabled_at AS disabledAt,u.created_at AS createdAt,u.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM credentials c WHERE c.user_id=u.id AND c.revoked_at IS NULL) AS credentialCount FROM users u ORDER BY u.created_at,u.id`).all() as unknown as (AccessUser & { credentialCount: number })[];
  }

  private protectLastAdmin(userId: string, credential?: AccessCredential): void {
    const user = this.getUser(userId);
    if (!user || user.role !== 'admin' || user.disabledAt !== null) return;
    // Preserve the last working administrator credential separately on every approved RP.
    for (const adminRpId of new Set(adminAccessOrigins().map(origin => origin.hostname))) {
      if (credential ? credential.rpId !== adminRpId : !this.db.prepare('SELECT id FROM credentials WHERE user_id=? AND rp_id=? AND revoked_at IS NULL LIMIT 1').get(userId, adminRpId)) continue;
      const other = this.db.prepare(`SELECT u.id FROM users u JOIN credentials c ON c.user_id=u.id
        WHERE u.role='admin' AND u.disabled_at IS NULL AND c.rp_id=? AND c.revoked_at IS NULL AND (u.id<>? OR (? IS NOT NULL AND c.id<>?)) LIMIT 1`).get(adminRpId, userId, credential?.id ?? null, credential?.id ?? null);
      if (!other) throw new AccessError('Нельзя отозвать последний действующий ключ последнего администратора', 409);
    }
  }

  revokeCredential(sessionHash: string, credentialId: string, now = Date.now()): void {
    this.transaction(() => {
      const actor = this.requiredSession(sessionHash);
      const credential = this.getCredential(credentialId);
      if (!credential || credential.userId !== actor.id) throw new AccessError('Ключ не найден', 404);
      if (credential.revokedAt !== null) return;
      this.protectLastAdmin(actor.id, credential);
      this.db.prepare('UPDATE credentials SET revoked_at=? WHERE id=?').run(now, credential.id);
      this.db.prepare('UPDATE sessions SET revoked_at=? WHERE credential_id=? AND revoked_at IS NULL').run(now, credential.id);
      this.audit(actor.id, 'passkey.revoked', credential.id, now);
    });
  }

  revokeUser(sessionHash: string, userId: string, now = Date.now()): void {
    this.transaction(() => {
      const actor = this.requiredSession(sessionHash, true);
      const user = this.getUser(userId);
      if (!user) throw new AccessError('Пользователь не найден', 404);
      this.protectLastAdmin(userId);
      this.db.prepare('UPDATE users SET disabled_at=?,updated_at=? WHERE id=?').run(now, now, userId);
      this.db.prepare('UPDATE credentials SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now, userId);
      this.db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now, userId);
      this.db.prepare('UPDATE invitations SET revoked_at=? WHERE (user_id=? OR issued_by=?) AND consumed_at IS NULL AND revoked_at IS NULL').run(now, userId, userId);
      this.audit(actor.id, 'user.revoked', userId, now);
    });
  }

  updateUser(sessionHash: string, input: { userId: string; name?: string; email?: string; role?: string }, admin: boolean, now = Date.now()): void {
    this.transaction(() => {
      const actor = this.requiredSession(sessionHash, admin);
      if (!admin && (input.userId !== actor.id || input.role !== undefined)) throw new AccessError('Недостаточно прав', 403);
      const user = this.getUser(input.userId);
      if (!user || user.disabledAt !== null) throw new AccessError('Пользователь не найден', 404);
      const profile = validateAccessProfile({ id: user.id, name: input.name ?? user.name, email: input.email ?? user.email, role: input.role ?? user.role });
      if (user.role === 'admin' && profile.role !== 'admin') this.protectLastAdmin(user.id);
      if (this.db.prepare('SELECT id FROM users WHERE email=? AND id<>?').get(profile.email, user.id)) throw new AccessError('Email уже используется', 409);
      this.db.prepare('UPDATE users SET name=?,email=?,role=?,updated_at=? WHERE id=?').run(profile.name, profile.email, profile.role, now, user.id);
      if (profile.role !== user.role) {
        this.db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now, user.id);
        this.db.prepare('UPDATE invitations SET revoked_at=? WHERE issued_by=? AND consumed_at IS NULL AND revoked_at IS NULL').run(now, user.id);
      }
      this.audit(actor.id, 'user.updated', user.id, now);
    });
  }
}

export function withInternalStore<T>(operation: (store: InternalAccessStore) => T, path = getInternalDbPath()): T {
  const store = new InternalAccessStore(path);
  try { return operation(store); }
  catch (error) {
    if (error instanceof AccessError || error instanceof InternalStoreUnavailable) throw error;
    throw new InternalStoreUnavailable();
  } finally { store.close(); }
}
