import { withInternalStore } from "../../../../../../../packages/db/src/internal-store";
import { authFailure, authJson, requireRequestSession, staffIdentity } from "../../../../../lib/auth";

export const runtime = "nodejs";
export async function GET(request: Request) {
  try {
    const session = requireRequestSession(request, "admin");
    const users = withInternalStore(store => store.listUsers());
    return authJson({ identity: staffIdentity(session), users: users.map(user => ({ id: user.id, name: user.name, email: user.email, role: user.role, disabledAt: user.disabledAt === null ? null : new Date(user.disabledAt).toISOString(), createdAt: new Date(user.createdAt).toISOString(), credentialCount: user.credentialCount })) });
  } catch (error) { return authFailure(error); }
}
