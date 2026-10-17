import { NextResponse, type NextRequest } from "next/server";
import { readRequestSession } from "./lib/auth";
import { webOrigins } from "./lib/host-policy";
import { perimeterPolicy, safeAccessDestination } from "./lib/private-perimeter";

const privateHeaders = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow, noarchive" };

export async function proxy(request: NextRequest) {
  const origins = webOrigins();
  const pathname = request.nextUrl.pathname;
  const policy = perimeterPolicy(request, pathname, origins);
  if (policy === "not-found") return new NextResponse("Not found", { status: 404, headers: privateHeaders });
  if (policy === "entry-redirect") {
    const target = new URL(`${pathname}${request.nextUrl.search}`, origins.admin);
    return NextResponse.redirect(target, { status: 307, headers: privateHeaders });
  }
  if (policy !== "public" && !await readRequestSession(request)) {
    if (policy === "private-page") {
      const target = new URL("/login", origins.admin);
      target.searchParams.set("next", safeAccessDestination(`${pathname}${request.nextUrl.search}`));
      return NextResponse.redirect(target, { status: 307, headers: privateHeaders });
    }
    return NextResponse.json({ error: "Требуется вход с ключом доступа." }, { status: 401, headers: privateHeaders });
  }
  const requestHeaders = new Headers(request.headers);
  // Overwrite, never trust a caller-supplied hint used by the server layout.
  requestHeaders.set("x-saq-auth-shell", pathname === "/login" || pathname === "/invite" ? "1" : "0");
  // Do not replace Vary: Next owns the RSC/router response variants.
  return NextResponse.next({ request: { headers: requestHeaders }, headers: privateHeaders });
}

export const config = {
  matcher: ["/:path*"],
};
