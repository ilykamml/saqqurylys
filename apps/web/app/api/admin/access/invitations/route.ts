import { withInternalStore } from "../../../../../../../packages/db/src/internal-store";
import { assertManagementCsrf, assertSameOrigin, authFailure, authJson, authString, invitationDto, readAuthJson, requireRequestSession, staffIdentity } from "../../../../../lib/auth";
import { webOrigins } from "../../../../../lib/host-policy";

export const runtime = "nodejs";
export async function GET(request: Request) {
  try {
    const session = requireRequestSession(request, "admin");
    const invitations = withInternalStore(store => store.listInvitations());
    return authJson({ identity: staffIdentity(session), invitations: invitations.map(invitationDto) });
  } catch (error) { return authFailure(error); }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const session = requireRequestSession(request, "admin");
    const body = await readAuthJson(request, 4096);
    assertManagementCsrf(body, session);
    const name = authString(body, "name");
    const email = authString(body, "email", 254);
    const role = authString(body, "role");
    const issued = withInternalStore(store => store.createAdminInvitation(session.tokenHash, { name, email, role }));
    const origins = webOrigins();
    const invitationURL = new URL("/invite", issued.invitation.role === "admin" ? origins.admin : origins.public);
    invitationURL.hash = new URLSearchParams({ token: issued.token }).toString();
    return authJson({ invitationURL: invitationURL.href, invitation: invitationDto(issued.invitation) });
  } catch (error) { return authFailure(error); }
}
