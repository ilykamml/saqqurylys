import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  AccessError, CHALLENGE_TTL_MS, INVITATION_TTL_MS, InternalAccessStore,
  InternalStoreUnavailable, hashAccessToken, initializeInternalStore,
} from './internal-store.js';
import type { AccessInvitation, IssuedSession } from './internal-store.js';

const now = 1_800_000_000_000;
const browserHash = hashAccessToken('store-test-browser');
const origin = 'https://admin.example.test';
const rpId = new URL(origin).hostname;

function register(store: InternalAccessStore, invitation: AccessInvitation, credentialId: string, at = now): IssuedSession {
  const challenge = store.createChallenge({ purpose: 'registration', challenge: `registration-${credentialId}`, browserHash, userId: invitation.userId, invitationId: invitation.id, sessionHash: null }, at);
  return store.completeRegistration({ challengeId: challenge.id, browserHash, origin, credential: { id: credentialId, rpId, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'], deviceType: 'multiDevice', backedUp: true, label: 'Test key' } }, at);
}

function fixture(t: { after: (callback: () => void) => void }) {
  const previousOrigin = process.env.ADMIN_ORIGIN;
  process.env.ADMIN_ORIGIN = origin;
  t.after(() => { if (previousOrigin === undefined) delete process.env.ADMIN_ORIGIN; else process.env.ADMIN_ORIGIN = previousOrigin; });
  const directory = mkdtempSync(join(tmpdir(), 'saq-access-store-'));
  const path = join(directory, 'access', 'internal.sqlite');
  initializeInternalStore(path);
  const store = new InternalAccessStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const bootstrap = store.createOperatorInvitation({ purpose: 'bootstrap', id: 'existing-actor', name: 'Owner', email: 'owner@example.test' }, now);
  return { store, path, bootstrap };
}

test('explicit initialization is durable, private, independent of PG/Redis and never implicit', t => {
  const directory = mkdtempSync(join(tmpdir(), 'saq-access-missing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const missing = join(directory, 'missing.sqlite');
  assert.throws(() => new InternalAccessStore(missing), InternalStoreUnavailable);
  assert.equal(existsSync(missing), false);
  const { store, path, bootstrap } = fixture(t);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700);
  assert.equal(store.listUsers().length, 0);
  assert.throws(() => store.createOperatorInvitation({ purpose: 'bootstrap', id: 'other', name: 'Other', email: 'other@example.test' }, now), AccessError);
  const issued = register(store, bootstrap.invitation, 'owner-key');
  assert.equal(issued.session.id, 'existing-actor');
  assert.equal(issued.session.role, 'admin');
  const reopened = new InternalAccessStore(path);
  try {
    assert.equal(reopened.readSession(hashAccessToken(issued.token))?.id, 'existing-actor');
    assert.equal(reopened.readSession(issued.token), null);
  } finally { reopened.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT token_hash FROM sessions').get()?.token_hash, hashAccessToken(issued.token));
    assert.equal(db.prepare('SELECT token_hash FROM invitations').get()?.token_hash, hashAccessToken(bootstrap.token));
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM access_audit').all()), new RegExp(`${issued.token}|${bootstrap.token}`, 'u'));
  } finally { db.close(); }
});

test('options do not consume invites; browser/purpose/expiry binding and atomic second-winner rejection hold', t => {
  const { store, path, bootstrap } = fixture(t);
  const first = store.createChallenge({ purpose: 'registration', challenge: 'first', browserHash, userId: bootstrap.invitation.userId, invitationId: bootstrap.invitation.id, sessionHash: null }, now);
  const second = store.createChallenge({ purpose: 'registration', challenge: 'second', browserHash, userId: bootstrap.invitation.userId, invitationId: bootstrap.invitation.id, sessionHash: null }, now);
  assert.equal(store.invitationByToken(hashAccessToken(bootstrap.token), now).consumedAt, null);
  assert.throws(() => store.getChallenge(first.id, 'other-browser', 'registration', now), AccessError);
  assert.throws(() => store.getChallenge(first.id, browserHash, 'authentication', now), AccessError);
  assert.throws(() => store.getChallenge(first.id, browserHash, 'registration', now + CHALLENGE_TTL_MS), AccessError);
  const credential = { id: 'winner-key', rpId, publicKey: new Uint8Array([1]), counter: 0, transports: [], deviceType: 'singleDevice' as const, backedUp: false, label: 'Owner' };
  const competing = new InternalAccessStore(path);
  try {
    store.completeRegistration({ challengeId: first.id, browserHash, origin, credential }, now);
    assert.throws(() => competing.completeRegistration({ challengeId: second.id, browserHash, origin, credential: { ...credential, id: 'loser-key' } }, now), AccessError);
    assert.throws(() => store.completeRegistration({ challengeId: first.id, browserHash, origin, credential }, now), AccessError);
    assert.equal(competing.listUsers().length, 1);
    assert.equal(competing.listCredentials('existing-actor').length, 1);
    assert.equal(competing.getCredential('loser-key'), null);
  } finally { competing.close(); }
  assert.throws(() => store.invitationByToken(hashAccessToken(bootstrap.token), now), AccessError);
});

test('credential conflicts roll back invite/challenge consumption and invitations expire or revoke', t => {
  const { store, bootstrap } = fixture(t);
  const owner = register(store, bootstrap.invitation, 'owner-key');
  const invitation = store.createAdminInvitation(owner.session.tokenHash, { name: 'Analyst', email: 'analyst@example.test', role: 'analyst' }, now);
  const challenge = store.createChallenge({ purpose: 'registration', challenge: 'analyst', browserHash, userId: invitation.invitation.userId, invitationId: invitation.invitation.id, sessionHash: null }, now);
  const credential = { id: 'owner-key', rpId, publicKey: new Uint8Array([1]), counter: 0, transports: [], deviceType: 'singleDevice' as const, backedUp: false, label: 'Analyst' };
  assert.throws(() => store.completeRegistration({ challengeId: challenge.id, browserHash, origin, credential }, now), AccessError);
  assert.equal(store.getUser(invitation.invitation.userId), null);
  assert.equal(store.invitationByToken(hashAccessToken(invitation.token), now).consumedAt, null);
  assert.equal(store.getChallenge(challenge.id, browserHash, 'registration', now).consumedAt, null);
  assert.throws(() => store.invitationByToken(hashAccessToken(invitation.token), now + INVITATION_TTL_MS), AccessError);
  store.revokeInvitation(invitation.invitation.id, owner.session.tokenHash, now);
  assert.throws(() => store.completeRegistration({ challengeId: challenge.id, browserHash, origin, credential: { ...credential, id: 'analyst-key' } }, now), AccessError);
});

test('last-admin guards, account role checks, developer isolation and revocation use current durable state', t => {
  const { store, bootstrap } = fixture(t);
  const owner = register(store, bootstrap.invitation, 'owner-key');
  assert.throws(() => store.revokeCredential(owner.session.tokenHash, 'owner-key', now), /последн/u);
  assert.throws(() => store.revokeUser(owner.session.tokenHash, owner.session.id, now), /последн/u);
  assert.throws(() => store.updateUser(owner.session.tokenHash, { userId: owner.session.id, role: 'analyst' }, true, now), /последн/u);
  const developer = store.createOperatorInvitation({ purpose: 'signup', id: 'developer', name: 'Developer', email: 'dev@example.test' }, now);
  const devSession = register(store, developer.invitation, 'developer-key');
  assert.equal(devSession.session.role, 'analyst');
  assert.throws(() => store.createAdminInvitation(devSession.session.tokenHash, { name: 'Escalated', email: 'x@example.test', role: 'admin' }, now), error => error instanceof AccessError && error.status === 403);
  assert.throws(() => store.updateUser(devSession.session.tokenHash, { userId: 'developer', role: 'admin' }, false, now), AccessError);
  store.updateUser(devSession.session.tokenHash, { userId: 'developer', name: 'Updated', email: 'newdev@example.test' }, false, now);
  assert.equal(store.readSession(devSession.session.tokenHash)?.name, 'Updated');
  store.revokeUser(owner.session.tokenHash, 'developer', now);
  assert.equal(store.readSession(devSession.session.tokenHash), null);
  assert.equal(store.readSession(owner.session.tokenHash)?.id, 'existing-actor');
  const nextAdmin = store.createAdminInvitation(owner.session.tokenHash, { name: 'Second Admin', email: 'admin2@example.test', role: 'admin' }, now);
  const admin2 = register(store, nextAdmin.invitation, 'second-admin-key');
  store.updateUser(owner.session.tokenHash, { userId: admin2.session.id, role: 'analyst' }, true, now);
  assert.equal(store.readSession(admin2.session.tokenHash), null);
  assert.equal(store.getUser(admin2.session.id)?.role, 'analyst');
});

test('authenticated key addition binds original session; logout, revocation and operator re-enrol never mint bypass sessions', t => {
  const { store, bootstrap } = fixture(t);
  const owner = register(store, bootstrap.invitation, 'owner-key');
  const addition = store.createChallenge({ purpose: 'registration', challenge: 'additional', browserHash, userId: owner.session.id, invitationId: null, sessionHash: owner.session.tokenHash }, now);
  const credential = { id: 'second-key', rpId, publicKey: new Uint8Array([2]), counter: 0, transports: [], deviceType: 'singleDevice' as const, backedUp: false, label: 'Second' };
  assert.throws(() => store.completeRegistration({ challengeId: addition.id, browserHash, origin, credential }, now), AccessError);
  const next = store.completeRegistration({ challengeId: addition.id, browserHash, origin, credential, sessionHash: owner.session.tokenHash }, now);
  assert.equal(store.readSession(owner.session.tokenHash), null);
  store.revokeCredential(next.session.tokenHash, 'owner-key', now);
  assert.equal(store.getCredential('owner-key')?.revokedAt, now);
  assert.throws(() => store.revokeCredential(next.session.tokenHash, 'second-key', now), /последн/u);
  const recovery = store.createOperatorInvitation({ purpose: 're-enrolment', id: owner.session.id }, now);
  assert.equal(store.readSession(next.session.tokenHash), null);
  assert.equal(store.listCredentials(owner.session.id).length, 0);
  const recovered = register(store, recovery.invitation, 'recovered-key');
  assert.equal(recovered.session.id, owner.session.id);
  assert.equal(recovered.session.role, 'admin');
  store.revokeSession(recovered.session.tokenHash, now);
  assert.equal(store.readSession(recovered.session.tokenHash), null);
});

test('a session survives a long work period but logout still revokes it immediately', t => {
  const { store, bootstrap } = fixture(t);
  const owner = register(store, bootstrap.invitation, 'owner-key');
  t.mock.timers.enable({ apis: ['Date'], now });
  t.mock.timers.setTime(now + 48 * 60 * 60 * 1000);
  assert.equal(store.readSession(owner.session.tokenHash)?.id, owner.session.id);
  store.revokeSession(owner.session.tokenHash);
  assert.equal(store.readSession(owner.session.tokenHash), null);
});

test('explicit legacy migration preserves keys and live sessions without reviving expired or revoked sessions', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const directory = mkdtempSync(join(tmpdir(), 'saq-access-migration-'));
  const path = join(directory, 'internal.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  initializeInternalStore(path);
  const previous = new InternalAccessStore(path);
  let owner: IssuedSession;
  try {
    const bootstrap = previous.createOperatorInvitation({ purpose: 'bootstrap', id: 'owner', name: 'Owner', email: 'owner@example.test' }, now);
    owner = register(previous, bootstrap.invitation, 'owner-key');
  } finally { previous.close(); }
  const expiredHash = hashAccessToken('expired');
  const revokedHash = hashAccessToken('revoked');
  const legacy = new DatabaseSync(path);
  try {
    // Reconstruct the pre-host-binding schema, not a v3 schema with an old version flag.
    legacy.exec('ALTER TABLE credentials DROP COLUMN rp_id; ALTER TABLE sessions DROP COLUMN origin; ALTER TABLE sessions ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0; PRAGMA user_version = 1;');
    legacy.prepare('UPDATE sessions SET expires_at=?').run(now + 30 * 60 * 1000);
    legacy.prepare('INSERT INTO sessions(token_hash,user_id,credential_id,csrf,issued_at,expires_at,revoked_at) SELECT ?,user_id,credential_id,csrf,issued_at,?,? FROM sessions WHERE token_hash=?')
      .run(expiredHash, now - 1, null, owner.session.tokenHash);
    legacy.prepare('INSERT INTO sessions(token_hash,user_id,credential_id,csrf,issued_at,expires_at,revoked_at) SELECT ?,user_id,credential_id,csrf,issued_at,?,? FROM sessions WHERE token_hash=?')
      .run(revokedHash, now + 30 * 60 * 1000, now - 1, owner.session.tokenHash);
  } finally { legacy.close(); }
  assert.throws(() => new InternalAccessStore(path), InternalStoreUnavailable);
  assert.throws(() => initializeInternalStore(path), /ADMIN_ORIGIN/u);
  initializeInternalStore(path, { legacyAdminOrigin: origin });
  initializeInternalStore(path, { legacyAdminOrigin: origin });
  const migrated = new InternalAccessStore(path);
  try {
    t.mock.timers.setTime(now + 48 * 60 * 60 * 1000);
    assert.equal(migrated.readSession(owner.session.tokenHash)?.id, 'owner');
    assert.equal(migrated.readSession(owner.session.tokenHash)?.origin, origin);
    assert.equal(migrated.readSession(expiredHash), null);
    assert.equal(migrated.readSession(revokedHash), null);
    assert.deepEqual(migrated.getCredential('owner-key')?.publicKey, new Uint8Array([1, 2, 3]));
    assert.equal(migrated.getCredential('owner-key')?.userId, 'owner');
    assert.equal(migrated.getCredential('owner-key')?.rpId, rpId);
    assert.equal(migrated.listUsers()[0]?.role, 'admin');
  } finally { migrated.close(); }
});
