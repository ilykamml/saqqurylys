import { withInternalStore } from "../../../../../../../packages/db/src/internal-store";
import { assertManagementCsrf, assertSameOrigin, authFailure, authJson, authString, readAuthJson, requireRequestSession } from "../../../../../lib/auth";

export const runtime = "nodejs";
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const session = requireRequestSession(request);
    const body = await readAuthJson(request, 4096);
    assertManagementCsrf(body, session);
    const credentialId = authString(body, "credentialId", 2048);
    withInternalStore(store => store.revokeCredential(session.tokenHash, credentialId));
    return authJson({ ok: true });
  } catch (error) { return authFailure(error); }
}
