import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getActiveDataset } from '../../../packages/config/src/index';
import type { ViewTarget } from '@saq/db';
import type { StaffIdentity } from './auth';

/** The CSRF secret binds the selected server-rendered version to this authenticated actor. */
export function openedVersionToken(actor: StaffIdentity, target: ViewTarget): string {
  const payload = Buffer.from(JSON.stringify({ ...target, actorId: actor.id, dataset: getActiveDataset() })).toString('base64url');
  return `${payload}.${createHmac('sha256', actor.csrf).update(payload).digest('base64url')}`;
}

export function readOpenedVersionToken(actor: StaffIdentity, token: string): ViewTarget | null {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = createHmac('sha256', actor.csrf).update(payload).digest('base64url');
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return value.actorId === actor.id && value.dataset === getActiveDataset()
      && ['assessment', 'material'].includes(value.kind)
      && typeof value.subjectId === 'string' && typeof value.versionId === 'string'
      ? { kind: value.kind, subjectId: value.subjectId, versionId: value.versionId } : null;
  } catch { return null; }
}
