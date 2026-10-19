import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { hashAccessToken, initializeInternalStore, withInternalStore } from '../internal-store.js';

/** Test-only storage fixture. It uses the real registration transaction and server-generated opaque session, never an HTTP mint endpoint. */
export function createInternalAuthFixture(directory: string, origins: { origin?: string; publicOrigin?: string } = {}) {
  const fixtureDirectory = join(directory, `internal-auth-${randomUUID()}`);
  const path = join(fixtureDirectory, 'internal.sqlite');
  const saved = { INTERNAL_DB_PATH: process.env.INTERNAL_DB_PATH, APP_ORIGIN: process.env.APP_ORIGIN, ADMIN_ORIGIN: process.env.ADMIN_ORIGIN };
  const origin = origins.origin ?? 'https://auth-fixture.example.test';
  const host = new URL(origin).host;
  const userId = `test-staff-${randomUUID()}`;
  initializeInternalStore(path);
  const issued = withInternalStore(store => {
    const invitation = store.createOperatorInvitation({ purpose: 'bootstrap', id: userId, name: 'Test Staff', email: 'staff@example.test' });
    const browserHash = hashAccessToken(`fixture-${randomUUID()}`);
    const challenge = store.createChallenge({ purpose: 'registration', challenge: randomUUID(), browserHash, userId, invitationId: invitation.invitation.id, sessionHash: null });
    // Domain-route tests exercise durable session validation, not WebAuthn. Auth tests independently execute real attestation/signature verification.
    return store.completeRegistration({ challengeId: challenge.id, browserHash, origin, credential: { id: `fixture-key-${randomUUID()}`, rpId: new URL(origin).hostname, publicKey: new Uint8Array([1]), counter: 0, transports: [], deviceType: 'singleDevice', backedUp: false, label: 'Domain route test fixture' } });
  }, path);
  process.env.INTERNAL_DB_PATH = path;
  process.env.APP_ORIGIN = origins.publicOrigin ?? 'https://entry-fixture.example.test';
  process.env.ADMIN_ORIGIN = origin;
  const cookie = `${new URL(origin).protocol === 'https:' ? '__Host-' : ''}saq_session=${issued.token}`;
  return {
    userId, csrf: issued.session.csrf, origin, host, cookie,
    headers: { host, cookie },
    cleanup(): void {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(fixtureDirectory, { recursive: true, force: true });
    },
  };
}
