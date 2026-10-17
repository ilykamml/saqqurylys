import { withInternalStore } from "../../../../../../../../packages/db/src/internal-store";
import { assertManagementCsrf, assertSameOrigin, authFailure, authJson, authString, readAuthJson, requireRequestSession } from "../../../../../../lib/auth";

export const runtime = "nodejs";
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const session = requireRequestSession(request, "admin");
    const body = await readAuthJson(request, 4096);
    assertManagementCsrf(body, session);
    const userId = authString(body, "userId");
    const name = body.name === undefined ? undefined : authString(body, "name");
    const email = body.email === undefined ? undefined : authString(body, "email", 254);
    const role = body.role === undefined ? undefined : authString(body, "role");
    withInternalStore(store => store.updateUser(session.tokenHash, { userId, name, email, role }, true));
    return authJson({ ok: true });
  } catch (error) { return authFailure(error); }
}
