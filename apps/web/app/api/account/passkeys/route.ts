import { withInternalStore } from "../../../../../../packages/db/src/internal-store";
import { authFailure, authJson, requireRequestSession, staffIdentity } from "../../../../lib/auth";

export const runtime = "nodejs";
export async function GET(request: Request) {
  try {
    const session = requireRequestSession(request);
    const credentials = withInternalStore(store => store.listCredentials(session.id));
    return authJson({ identity: staffIdentity(session), credentials: credentials.map(credential => ({ id: credential.id, label: credential.label, createdAt: new Date(credential.createdAt).toISOString(), lastUsedAt: credential.lastUsedAt === null ? null : new Date(credential.lastUsedAt).toISOString() })) });
  } catch (error) { return authFailure(error); }
}
