import { authFailure, authJson, requireRequestSession, staffIdentity } from "../../../../lib/auth";

export const runtime = "nodejs";
export async function GET(request: Request) {
  try {
    const session = requireRequestSession(request);
    return authJson({ identity: staffIdentity(session), expiresAt: new Date(session.expiresAt).toISOString() });
  } catch (error) { return authFailure(error); }
}
