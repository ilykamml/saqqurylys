import { NextResponse } from "next/server";
import { assertCsrf, assertSameOrigin, authFailure, authJson, readAuthJson, requestOrigin, requestSessionHash, setAuthCookie, staffIdentity } from "../../../../lib/auth";
import { readForm } from "../../../../lib/http";
import { AccessError, withInternalStore } from "../../../../../../packages/db/src/internal-store";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const json = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
    const tokenHash = requestSessionHash(request);
    const session = tokenHash ? withInternalStore(store => store.readSession(tokenHash)) : null;
    if (session && session.origin !== requestOrigin(request)) throw new AccessError("Требуется вход", 401);
    if (session) {
      let csrf: FormDataEntryValue | null;
      if (json) {
        const body = await readAuthJson(request, 4096);
        csrf = typeof body.csrf === "string" ? body.csrf : null;
      } else {
        let form: FormData;
        try { form = await readForm(request, 4096); }
        catch { throw new AccessError("Некорректная форма выхода"); }
        csrf = form.get("csrf");
      }
      assertCsrf(csrf, staffIdentity(session));
    }
    if (tokenHash) withInternalStore(store => store.revokeSession(tokenHash));
    const response = json || request.headers.get("accept")?.includes("application/json")
      ? authJson({ ok: true })
      : NextResponse.redirect(new URL("/login", requestOrigin(request)), 303);
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    setAuthCookie(request, response, "session", null);
    setAuthCookie(request, response, "binding", null);
    return response;
  } catch (error) { return authFailure(error); }
}
