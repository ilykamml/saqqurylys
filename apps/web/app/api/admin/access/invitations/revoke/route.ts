import { withInternalStore } from "../../../../../../../../packages/db/src/internal-store";
import { assertManagementCsrf, assertSameOrigin, authFailure, authJson, authString, readAuthJson, requireRequestSession } from "../../../../../../lib/auth";

export const runtime = "nodejs";
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const session = requireRequestSession(request, "admin");
    const body = await readAuthJson(request, 4096);
    assertManagementCsrf(body, session);
    const invitationId = authString(body, "invitationId");
    withInternalStore(store => store.revokeInvitation(invitationId, session.tokenHash));
    return authJson({ ok: true });
  } catch (error) { return authFailure(error); }
}
